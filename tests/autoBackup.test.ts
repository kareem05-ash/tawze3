import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { SqlJsDb } from './helpers/sqljsDb';
import { migrate } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import * as S from '../src/services';
import { idbBackupStore } from '../src/db/backupStores';
import { MemStore } from './helpers/memStore';

const day = (d: number, m = 11) => `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const at = (iso: string) => new Date(`${iso}T09:00:00`);
const run = (iso: string, keep?: number) => S.runAutoBackupIfDue(db, store, iso, at(iso), keep);

let db: SqlJsDb; let store: MemStore;
beforeEach(async () => { db = await SqlJsDb.open(); await migrate(db, MIGRATIONS); store = new MemStore(); await S.createParty(db, { kind: 'customer', name: 'النور' }); });

describe('file names', () => {
  it('recognises only automatic-backup names', () => {
    expect(S.parseAutoName('tawze3-backup-2026-11-29.json')).toEqual({ date: '2026-11-29' });
    expect(S.parseAutoName('tawze3-backup-2026-11-29 (1).json')).toEqual({ date: '2026-11-29' });
    for (const n of ['tawze3-backup-2026-11-29-10-20-30.json', 'tawze3-backup-2026-13-40.json', 'tawze3-backup-2026-11-29.json.tmp', 'tawze3-backup-2026-11-29.enc.json', 'tawze3-before-restore-2026-11-29.json', 'notes.json', 'x/tawze3-backup-2026-11-29.json'])
      expect(S.parseAutoName(n), n).toBeNull();
  });
  it('uniqueName never returns a taken name', () => { expect(S.uniqueName(['a.json', 'a (1).json'], 'a.json')).toBe('a (2).json'); expect(S.uniqueName([], 'a.json')).toBe('a.json'); });
});

describe('daily automatic backup', () => {
  it('creates a valid, restorable backup with the deterministic dated name', async () => {
    const o = await run(day(25));
    expect(o).toMatchObject({ status: 'created', name: 'tawze3-backup-2026-11-25.json' });
    const target = await SqlJsDb.open(); await migrate(target, MIGRATIONS);
    await S.restoreBackup(target, store.files.get('tawze3-backup-2026-11-25.json')!, async () => {});
    expect((await S.listParties(target)).map(p => p.name)).toEqual(['النور']);
  });
  it('repeated launches the same day create nothing new, even in a fresh process (decided from the folder, not a counter)', async () => {
    await run(day(25));
    expect(await run(day(25))).toMatchObject({ status: 'already-done' });
    await S.setSetting(db, 'last_auto_backup_date', ''); await S.setSetting(db, 'last_auto_backup_at', '');   // old counters are irrelevant
    const fresh = new MemStore(); fresh.files = new Map(store.files);                                           // new store object = new process memo
    expect(await S.runAutoBackupIfDue(db, fresh, day(25), at(day(25)))).toMatchObject({ status: 'already-done' });
    expect(fresh.creates).toBe(0); expect(store.creates).toBe(1);
  });
  it('after the first verification, repeated resumes only list the folder (no re-reads)', async () => {
    await run(day(25)); const reads = store.reads;
    for (let i = 0; i < 5; i++) await run(day(25));
    expect(store.reads).toBe(reads); expect(store.creates).toBe(1);
  });
  it('re-creates today\'s backup if the user deleted it while the app stayed open', async () => {
    await run(day(25)); store.files.clear();
    expect(await run(day(25))).toMatchObject({ status: 'created' }); expect(store.autos()).toHaveLength(1);
  });
  it('concurrent lifecycle events share one run: exactly one file', async () => {
    const all = await Promise.all([run(day(25)), run(day(25)), run(day(25))]);
    expect(store.creates).toBe(1); expect(store.autos()).toHaveLength(1); expect(new Set(all.map(a => a.status)).size).toBe(1);
  });
  it('can be switched off', async () => {
    await S.setAutoBackupEnabled(db, false);
    expect(await run(day(25))).toEqual({ status: 'disabled' }); expect(store.files.size).toBe(0);
  });
  it('does not invent backups for days the app was not opened', async () => {
    await run(day(1)); await run(day(10));
    expect(store.autos()).toEqual(['tawze3-backup-2026-11-01.json', 'tawze3-backup-2026-11-10.json']);
  });
});

describe('retention: the latest 7 valid daily backups that exist', () => {
  it('keeps the newest 7 and removes older ones only after the new one is verified', async () => {
    for (let d = 1; d <= 10; d++) await run(day(d));
    expect(store.autos()[0]).toBe('tawze3-backup-2026-11-04.json'); expect(store.autos()).toHaveLength(7);
  });
  it('is about existing files, not calendar days: a gap does not shrink or fill the history', async () => {
    for (const d of [1, 2, 3, 4, 5, 6, 7]) await run(day(d));
    await run(day(20));                                   // opened again after a long gap
    expect(store.autos()).toEqual(['tawze3-backup-2026-11-02.json', 'tawze3-backup-2026-11-03.json', 'tawze3-backup-2026-11-04.json', 'tawze3-backup-2026-11-05.json', 'tawze3-backup-2026-11-06.json', 'tawze3-backup-2026-11-07.json', 'tawze3-backup-2026-11-20.json']);
  });
  it('works across a month boundary (ordering by actual date, not by file listing order)', async () => {
    for (const [m, d] of [[10, 28], [10, 29], [10, 30], [10, 31], [11, 1], [11, 2], [11, 3], [11, 4]] as const) await S.runAutoBackupIfDue(db, store, day(d, m), at(day(d, m)));
    expect(store.autos()).toHaveLength(7); expect(store.autos()).not.toContain('tawze3-backup-2026-10-28.json');
  });
  it('never deletes manual exports, safety copies, encrypted files or unrelated files', async () => {
    store.files.set('tawze3-backup-2026-11-25-10-30-00.json', 'manual export'); store.files.set('tawze3-before-restore-2026-11-01.json', 'safety');
    store.files.set('photo.jpg', 'x'); store.files.set('tawze3-backup-2026-11-01.json.tmp', 'tmp');
    store.files.set('tawze3-backup-2026-11-02.json', (await S.createBackupFile(db, { passphrase: 'secret1' })).text);   // encrypted, automatic-looking name
    for (let d = 3; d <= 14; d++) await run(day(d));
    for (const n of ['tawze3-backup-2026-11-25-10-30-00.json', 'tawze3-before-restore-2026-11-01.json', 'photo.jpg', 'tawze3-backup-2026-11-01.json.tmp', 'tawze3-backup-2026-11-02.json']) expect(store.files.has(n), n).toBe(true);
    expect(store.removed.every(n => S.parseAutoName(n))).toBe(true);
  });
  it('a failed new backup keeps every existing backup (nothing is deleted)', async () => {
    for (let d = 1; d <= 7; d++) await run(day(d));
    const before = [...store.files.keys()]; store.failCreate = true;
    expect(await run(day(8))).toMatchObject({ status: 'failed' }); expect(await S.getSetting(db, 'auto_backup_error')).toContain('disk full');
    expect([...store.files.keys()]).toEqual(before); expect(store.removed).toEqual([]);
    store.failCreate = false; expect(await run(day(8))).toMatchObject({ status: 'created' });   // retried later the same day
    expect(await S.getSetting(db, 'auto_backup_error')).toBe('');
  });
  it('an incomplete write is detected, only that new file is removed, and nothing old is deleted', async () => {
    for (let d = 1; d <= 7; d++) await run(day(d));
    store.corruptNextWrite = true; const o = await run(day(8));
    expect(o.status).toBe('failed'); expect(store.removed).toEqual(['tawze3-backup-2026-11-08.json']);
    expect(store.autos()).toHaveLength(7); expect(store.autos()[0]).toBe('tawze3-backup-2026-11-01.json');
  });
  it('if the partial file cannot be removed it stays (reported corrupt) and old backups are still untouched', async () => {
    for (let d = 1; d <= 7; d++) await run(day(d));
    store.corruptNextWrite = true; store.failRemove.add('tawze3-backup-2026-11-08.json');
    expect((await run(day(8))).status).toBe('failed'); expect(store.autos()).toHaveLength(8);
    expect(store.removed).toEqual([]);
  });
  it('corrupted files are reported, never deleted, never counted, and today still gets a valid backup next to a corrupt same-day file', async () => {
    store.files.set('tawze3-backup-2026-11-25.json', '{"format":"tawze3-backup","trunc');          // interrupted write from an earlier run
    for (let d = 1; d <= 9; d++) store.files.set(`tawze3-backup-2026-11-${String(d).padStart(2, '0')}.json`, '{broken');
    const o = await run(day(25));
    expect(o).toMatchObject({ status: 'created', name: 'tawze3-backup-2026-11-25 (1).json' });
    expect(store.files.get('tawze3-backup-2026-11-25.json')).toBe('{"format":"tawze3-backup","trunc');   // the damaged file is left exactly as it was
    expect(store.removed).toEqual([]);
    const report = await S.inspectAutoBackups(db, store);
    expect(report.files.filter(f => f.kind === 'corrupt')).toHaveLength(10); expect(report.files.find(f => f.name.endsWith('(1).json'))?.kind).toBe('valid');
  });
  it('a tampered file (checksum mismatch) and an empty file are "corrupt", not valid', async () => {
    const good = (await S.createBackup(db)).text; store.files.set('tawze3-backup-2026-11-01.json', good.replace('النور', 'النوز')); store.files.set('tawze3-backup-2026-11-02.json', '');
    const r = await S.inspectAutoBackups(db, store);
    expect(r.files.map(f => f.kind)).toEqual(['corrupt', 'corrupt']);
  });
  it('does not delete anything when the folder is revoked, missing, or cannot be listed', async () => {
    for (let d = 1; d <= 9; d++) store.files.set(`tawze3-backup-2026-11-0${d}.json`, (await S.createBackup(db)).text);   // 9 valid, over the limit
    for (const f of ['revoked', 'missing', 'not-configured', 'unsupported'] as const) { store.folder = f; expect(await run(day(25))).toEqual({ status: 'no-access', folder: f }); }
    store.folder = 'ready'; store.failList = true; expect((await run(day(25))).status).toBe('failed');
    expect(store.removed).toEqual([]); expect(store.creates).toBe(0); expect(store.autos()).toHaveLength(9);
  });
  it('a delete failure is reported but does not stop the other cleanups or lose the new backup', async () => {
    for (let d = 1; d <= 7; d++) await run(day(d));
    store.failRemove.add('tawze3-backup-2026-11-01.json'); await run(day(8)); await run(day(9));
    expect(store.autos()).toContain('tawze3-backup-2026-11-01.json'); expect(store.autos()).not.toContain('tawze3-backup-2026-11-02.json'); expect(store.autos()).toContain('tawze3-backup-2026-11-09.json');
  });
  it('files dated in the future (clock mistake) are kept and do not push real backups out', async () => {
    store.files.set('tawze3-backup-2027-01-01.json', (await S.createBackup(db)).text);
    for (let d = 1; d <= 9; d++) await run(day(d));
    expect(store.files.has('tawze3-backup-2027-01-01.json')).toBe(true); expect(store.autos().filter(n => n.startsWith('tawze3-backup-2026'))).toHaveLength(7);
  });
  it('same-day duplicates are not deleted while that day is retained', async () => {
    await run(day(25)); const t = store.files.get('tawze3-backup-2026-11-25.json')!; store.files.set('tawze3-backup-2026-11-25 (1).json', t);
    for (let d = 26; d <= 30; d++) await run(day(d));
    expect(store.autos()).toContain('tawze3-backup-2026-11-25 (1).json');
  });
});

describe('reinstall / reconnect', () => {
  it('after access is lost and restored, existing backups are discovered, kept, and today only gets a backup if none is valid', async () => {
    for (let d = 1; d <= 6; d++) await run(day(d));
    store.folder = 'revoked'; expect((await run(day(7))).status).toBe('no-access');            // reinstall: no access, nothing created or deleted
    expect(store.autos()).toHaveLength(6);
    store.folder = 'ready'; const fresh = new Map(store.files);                                // user re-selects the same folder in the new install
    const afterReinstall = new MemStore(); afterReinstall.files = fresh;
    expect((await S.inspectAutoBackups(db, afterReinstall)).files).toHaveLength(6);
    expect(await S.runAutoBackupIfDue(db, afterReinstall, day(7), at(day(7)))).toMatchObject({ status: 'created' });
    expect(afterReinstall.autos()).toHaveLength(7); expect(afterReinstall.removed).toEqual([]);   // 6 old ones untouched, 1 new
    expect(await S.runAutoBackupIfDue(db, afterReinstall, day(7), at(day(7)))).toMatchObject({ status: 'already-done' });
  });
  it('an existing valid backup from today (made before the reinstall) is reused, not duplicated or overwritten', async () => {
    await run(day(7)); const before = store.files.get('tawze3-backup-2026-11-07.json');
    const afterReinstall = new MemStore(); afterReinstall.files = new Map(store.files);
    expect(await S.runAutoBackupIfDue(db, afterReinstall, day(7), at(day(7)))).toMatchObject({ status: 'already-done' });
    expect(afterReinstall.creates).toBe(0); expect(afterReinstall.files.get('tawze3-backup-2026-11-07.json')).toBe(before);
  });
});

describe('browser development store', () => {
  it('create never overwrites and remove refuses non-automatic names', async () => {
    const a = await idbBackupStore.create('tawze3-backup-2026-11-25.json', 'one'); const b = await idbBackupStore.create('tawze3-backup-2026-11-25.json', 'two');
    expect([a.name, b.name]).toEqual(['tawze3-backup-2026-11-25.json', 'tawze3-backup-2026-11-25 (1).json']);
    expect(await idbBackupStore.read(a.name)).toBe('one'); await expect(idbBackupStore.remove('manual.json')).rejects.toThrow();
    await idbBackupStore.remove(a.name); await expect(idbBackupStore.read(a.name)).rejects.toThrow();
  });
});
