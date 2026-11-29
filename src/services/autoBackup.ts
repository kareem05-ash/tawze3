import type { Db } from '../db/types';
import { createBackup, isEncryptedBackup, validateBackup } from './backup';
import { getSetting, setSetting } from './settings';

/**
 * Automatic daily backups. See docs/BACKUP.md for the full policy; the rules in short:
 *  - at most one VALID backup per local calendar day, decided by inspecting the files that are really in the folder (never by a counter);
 *  - the new file is written, read back and validated BEFORE anything old is removed;
 *  - the newest AUTO_KEEP valid daily backups that actually exist are kept (not "the last 7 calendar days": gaps are not filled);
 *  - only files that are recognised as automatic backups AND validate are ever deleted. Corrupt, encrypted, unreadable, foreign,
 *    manual-export and future-dated files are never touched;
 *  - folder inaccessible / listing failed / write failed  =>  nothing is deleted.
 */
export const AUTO_KEEP = 7;
export const AUTO_FOLDER_LABEL = 'Download/Tawze3/AutoBackup';

/** not-configured: never chosen · revoked: access lost (reinstall, user removed it) · missing: folder deleted/unavailable · unsupported: no native bridge */
export type FolderState = 'not-configured' | 'revoked' | 'missing' | 'ready' | 'unsupported';
export interface StoredFile { name: string; size: number; modified?: number }

/** Where automatic backups live. Android: the user-chosen public folder (SAF). Browser development: IndexedDB. */
export interface AutoBackupStore {
  /** Human-readable location shown in the UI. */
  readonly location: string;
  /** false for the browser development store (data lives in the browser profile, not in a user-visible folder). */
  readonly userVisible: boolean;
  status(): Promise<FolderState>;
  list(): Promise<StoredFile[]>;
  read(name: string): Promise<string>;
  /** Creates a NEW file and returns its real name. Must never overwrite: if the name is taken the store picks a unique one. */
  create(name: string, text: string): Promise<{ name: string; size: number }>;
  /** Only ever called with names that parseAutoName() accepts. */
  remove(name: string): Promise<void>;
  /** Lets the user (re)select the folder. Absent on stores that need no permission. */
  requestAccess?(): Promise<'granted' | 'cancelled' | 'wrong-folder'>;
}

// ---- file names ---------------------------------------------------------------------------------------------------------------

const AUTO_NAME = /^tawze3-backup-(\d{4}-\d{2}-\d{2})(?: \((\d+)\))?\.json$/;
export const autoFileName = (date: string) => `tawze3-backup-${date}.json`;
const isRealDate = (s: string) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
/** Recognises ONLY automatic-backup names (`tawze3-backup-YYYY-MM-DD.json`, or `... (1).json` when the provider made the name unique). */
export function parseAutoName(name: string): { date: string } | null {
  const m = AUTO_NAME.exec(name);
  return m && isRealDate(m[1]!) ? { date: m[1]! } : null;
}
/** The provider-independent "make this name unique" rule used by stores that must do it themselves. */
export function uniqueName(existing: Iterable<string>, desired: string): string {
  const taken = new Set(existing); if (!taken.has(desired)) return desired;
  const dot = desired.lastIndexOf('.'); const base = dot > 0 ? desired.slice(0, dot) : desired; const ext = dot > 0 ? desired.slice(dot) : '';
  for (let i = 1; ; i++) { const n = `${base} (${i})${ext}`; if (!taken.has(n)) return n; }
}

// ---- inspecting files ----------------------------------------------------------------------------------------------------------

export type FileKind = 'valid' | 'corrupt' | 'encrypted' | 'unreadable';
export interface AutoFileInfo { name: string; size: number; modified?: number; date: string; kind: FileKind; createdAt?: string; reason?: string }

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads and fully validates one file (format, checksum, schema, tables). Never changes anything. */
export async function inspectAutoFile(db: Db, store: AutoBackupStore, f: StoredFile): Promise<AutoFileInfo> {
  const parsed = parseAutoName(f.name); const base = { name: f.name, size: f.size, modified: f.modified, date: parsed?.date ?? '' };
  if (f.size === 0) return { ...base, kind: 'corrupt', reason: 'empty file' };
  let text: string;
  try { text = await store.read(f.name); } catch (e) { return { ...base, kind: 'unreadable', reason: reasonOf(e) }; }
  if (isEncryptedBackup(text)) return { ...base, kind: 'encrypted' };
  try { const { summary } = await validateBackup(db, text); return { ...base, kind: 'valid', createdAt: summary.createdAt }; }
  catch (e) { return { ...base, kind: 'corrupt', reason: reasonOf(e) }; }
}

/** All recognised automatic backups in the folder, newest first, each validated. Empty (and no error) if the folder is not accessible. */
export async function inspectAutoBackups(db: Db, store: AutoBackupStore): Promise<{ folder: FolderState; files: AutoFileInfo[]; error?: string }> {
  const folder = await safeStatus(store);
  if (folder !== 'ready') return { folder, files: [] };
  let list: StoredFile[];
  try { list = await store.list(); } catch (e) { return { folder, files: [], error: reasonOf(e) }; }
  const files: AutoFileInfo[] = [];
  for (const f of list.filter(x => parseAutoName(x.name))) files.push(await inspectAutoFile(db, store, f));
  files.sort((a, b) => b.date.localeCompare(a.date) || b.name.localeCompare(a.name));
  return { folder, files };
}
const safeStatus = async (s: AutoBackupStore): Promise<FolderState> => { try { return await s.status(); } catch { return 'unsupported'; } };

// ---- settings -----------------------------------------------------------------------------------------------------------------

export const autoBackupEnabled = async (db: Db) => (await getSetting(db, 'auto_backup')) !== 'off';
export const setAutoBackupEnabled = (db: Db, on: boolean) => setSetting(db, 'auto_backup', on ? 'on' : 'off');

// ---- the daily run -------------------------------------------------------------------------------------------------------------

export interface CleanupReport { deleted: string[]; failed: { name: string; error: string }[]; skipped?: 'no-access' | 'list-failed' | 'nothing-to-do' }
export type AutoOutcome =
  | { status: 'disabled' }
  | { status: 'no-access'; folder: FolderState }
  | { status: 'already-done'; name: string; cleanup: CleanupReport }
  | { status: 'created'; name: string; cleanup: CleanupReport }
  | { status: 'failed'; error: string };

/** What this process already verified today, per store. Lets repeated resumes cost one cheap listing instead of re-reading files. */
const verified = new WeakMap<AutoBackupStore, { date: string; name: string; size: number }>();
const inFlight = new WeakMap<AutoBackupStore, Promise<AutoOutcome>>();   // one run at a time per store

/**
 * Attempts today's automatic backup. Safe to call as often as lifecycle events fire: concurrent calls share ONE run, and a day that
 * already has a valid backup in the folder results in no new file. Never throws.
 */
export function runAutoBackupIfDue(db: Db, store: AutoBackupStore, today: string, now = new Date(), keep = AUTO_KEEP): Promise<AutoOutcome> {
  const running = inFlight.get(store); if (running) return running;
  const run: Promise<AutoOutcome> = doRun(db, store, today, now, keep).catch((e): AutoOutcome => ({ status: 'failed', error: reasonOf(e) })).finally(() => { if (inFlight.get(store) === run) inFlight.delete(store); });
  inFlight.set(store, run); return run;
}

async function doRun(db: Db, store: AutoBackupStore, today: string, now: Date, keep: number): Promise<AutoOutcome> {
  if (!(await autoBackupEnabled(db))) return { status: 'disabled' };
  const folder = await safeStatus(store);
  if (folder !== 'ready') return { status: 'no-access', folder };            // nothing is created and nothing is deleted

  let files: StoredFile[];
  try { files = await store.list(); } catch (e) { return fail(db, `تعذّر قراءة مجلد النسخ: ${reasonOf(e)}`); }

  // Fast path: this process already verified today's file and it is still there, unchanged in size.
  const memo = verified.get(store);
  if (memo && memo.date === today) {
    const f = files.find(x => x.name === memo.name);
    if (f && f.size === memo.size) return { status: 'already-done', name: memo.name, cleanup: { deleted: [], failed: [], skipped: 'nothing-to-do' } };
  }

  // 1. Is there already a VALID backup for today? (a corrupt file with today's name does not count and is left alone)
  let todayName: string | undefined; let todaySize = 0;
  for (const f of files.filter(x => parseAutoName(x.name)?.date === today).sort((a, b) => a.name.localeCompare(b.name))) {
    if ((await inspectAutoFile(db, store, f)).kind === 'valid') { todayName = f.name; todaySize = f.size; break; }
  }

  let created = false;
  if (!todayName) {
    // 2. Create it: build -> self-validate -> write as a NEW file -> read back -> compare. Failure leaves every existing file untouched.
    let text: string;
    try { text = (await createBackup(db, now)).text; await validateBackup(db, text); } catch (e) { return fail(db, reasonOf(e)); }
    let res: { name: string; size: number };
    try { res = await store.create(autoFileName(today), text); } catch (e) { return fail(db, reasonOf(e)); }
    try {
      const back = await store.read(res.name);
      await validateBackup(db, back);
      if (back !== text) throw new Error('the stored file differs from what was written');
    } catch (e) {
      try { if (parseAutoName(res.name)) await store.remove(res.name); } catch { /* left in place; it is reported as corrupt and never auto-deleted */ } // only the file created by THIS run
      return fail(db, `فشل التحقق من النسخة بعد كتابتها: ${reasonOf(e)}`);
    }
    todayName = res.name; todaySize = res.size; created = true;
    await setSetting(db, 'last_auto_backup_at', now.toISOString()).catch(() => {});
  }
  await setSetting(db, 'auto_backup_error', '').catch(() => {});
  verified.set(store, { date: today, name: todayName, size: todaySize });

  // 3. Only now (a valid backup for today is confirmed) may old ones be removed.
  const cleanup = await cleanupOldBackups(db, store, today, todayName, keep);
  return created ? { status: 'created', name: todayName, cleanup } : { status: 'already-done', name: todayName, cleanup };
}

async function fail(db: Db, error: string): Promise<AutoOutcome> {
  await setSetting(db, 'auto_backup_error', error).catch(() => {});
  return { status: 'failed', error };
}

/**
 * Keeps the newest `keep` distinct backup DAYS that have a valid file and removes the valid files of older days.
 * Not deleted, ever: files not named like an automatic backup, corrupt/incomplete/encrypted/unreadable files, files dated after
 * `today` (clock anomaly), and `protect` (the file just confirmed). Individual delete failures are reported and do not stop the rest.
 */
export async function cleanupOldBackups(db: Db, store: AutoBackupStore, today: string, protect: string, keep = AUTO_KEEP): Promise<CleanupReport> {
  const none = (skipped?: CleanupReport['skipped']): CleanupReport => ({ deleted: [], failed: [], skipped });
  if ((await safeStatus(store)) !== 'ready') return none('no-access');
  let list: StoredFile[];
  try { list = await store.list(); } catch { return none('list-failed'); }
  const recognised = list.filter(f => { const p = parseAutoName(f.name); return p !== null && p.date <= today; });
  if (new Set(recognised.map(f => parseAutoName(f.name)!.date)).size <= keep) return none('nothing-to-do'); // cheap exit: cannot exceed the limit

  const valid: AutoFileInfo[] = [];
  for (const f of recognised) { const i = await inspectAutoFile(db, store, f); if (i.kind === 'valid') valid.push(i); }
  const days = [...new Set(valid.map(v => v.date))].sort().reverse();
  if (days.length <= keep) return none('nothing-to-do');
  const keepDays = new Set(days.slice(0, keep));
  const report = none();
  for (const v of valid) {
    if (keepDays.has(v.date) || v.name === protect) continue;
    try { await store.remove(v.name); report.deleted.push(v.name); } catch (e) { report.failed.push({ name: v.name, error: reasonOf(e) }); }
  }
  return report;
}
