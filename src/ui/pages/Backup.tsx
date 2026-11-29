import { useEffect, useState } from 'react';
import { ar } from '../../i18n/ar';
import { getBackupStore } from '../../db/backupStores';
import { exportBackupAs } from '../../export/backupExport';
import { shareBackupFile } from '../../export/backupShare';
import { saveSafetyCopy } from '../../export/safetyCopy';
import {
  autoBackupEnabled, createBackupFile, getSetting, inspectAutoBackups, lastBackupAt, markBackupDone, openBackupText, restoreBackup, runAutoBackupIfDue,
  setAutoBackupEnabled, validateBackup, type AutoFileInfo, type AutoOutcome, type FolderState,
} from '../../services';
import { AUTO_BACKUP_EVENT } from '../AutoBackupRunner';
import { useReadyDb } from '../DbProvider';
import { useGuard, useLoad } from '../hooks';
import { Collapse, ConfirmDialog, ErrorBox, Field, errText } from '../kit';
import { useToast } from '../toast';
import { dateLabel, todayIso } from '../format';

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const manualName = (encrypted: boolean) => `tawze3-backup-${stamp()}${encrypted ? '.enc' : ''}.json`;
const kb = (n: number) => `${Math.max(1, Math.round(n / 1024)).toLocaleString('ar-EG')} ${ar.backup.kb}`;
const folderText: Record<Exclude<FolderState, 'ready'>, string> = {
  'not-configured': ar.backup.folderNone, revoked: ar.backup.folderRevoked, missing: ar.backup.folderMissing, unsupported: ar.backup.folderUnsupported,
};
const kindLabel = (k: AutoFileInfo['kind']) => (k === 'valid' ? ar.backup.valid : k === 'corrupt' ? ar.backup.corrupt : k === 'encrypted' ? ar.backup.encryptedKind : ar.backup.unreadable);

export function BackupPage() {
  const { db } = useReadyDb(); const store = getBackupStore();
  const info = useLoad(async d => ({
    last: await lastBackupAt(d), err: await getSetting(d, 'auto_backup_error'), on: await autoBackupEnabled(d), auto: await inspectAutoBackups(d, store),
  }), []);
  const { reload } = info;
  useEffect(() => { window.addEventListener(AUTO_BACKUP_EVENT, reload); return () => window.removeEventListener(AUTO_BACKUP_EVENT, reload); }, [reload]); // the startup check finished
  const toast = useToast(); const op = useGuard(); const prep = useGuard(); const auto = useGuard();
  const [pass, setPass] = useState(''); const [err, setErr] = useState('');
  const [needPass, setNeedPass] = useState<string | null>(null); const [restorePass, setRestorePass] = useState('');
  const [pending, setPending] = useState<{ text: string; when: string } | null>(null);
  const folder: FolderState = info.data?.auto.folder ?? 'ready';
  const files = info.data?.auto.files ?? [];
  const lastValid = files.find(f => f.kind === 'valid');

  /** A fresh, validated backup (optionally encrypted) as text. */
  const fresh = async () => {
    const { text, encrypted } = await createBackupFile(db, { passphrase: pass || undefined });
    if (!encrypted) await validateBackup(db, text);
    return { text, encrypted };
  };
  const exportFresh = () => op.guard(async () => {
    setErr('');
    const r = await toast.run(async () => {
      const { text, encrypted } = await fresh(); const out = await exportBackupAs(text, manualName(encrypted));
      if (out.kind !== 'cancelled') await markBackupDone(db);
      return out;
    }, { loading: ar.fb.backupCreating, error: ar.fb.backupFailed, success: o => (o.kind === 'saved' ? ar.backup.exported : o.kind === 'downloaded' ? ar.backup.exportDownloaded : '') });
    if (r.ok && r.value.kind === 'cancelled') toast.info(ar.backup.exportCancelled);
    if (r.ok) reload();
  });
  const shareFresh = () => op.guard(async () => {
    setErr('');
    const r = await toast.run(async () => { const { text, encrypted } = await fresh(); return shareBackupFile(text, manualName(encrypted), ar.backup.title); }, { loading: ar.fb.backupCreating, error: ar.backup.shareFailed });
    if (r.ok) { if (r.value === 'cancelled') toast.info(ar.backup.shareCancelled); else if (r.value === 'shared') toast.info(ar.backup.shareOpened); else toast.success(ar.backup.exportDownloaded); }
  });
  const toggleAuto = (on: boolean) => auto.guard(async () => {
    const r = await toast.run(() => setAutoBackupEnabled(db, on), { success: on ? ar.fb.autoBackupOn : ar.fb.autoBackupOff, error: ar.fb.autoBackupFailed });
    reload(); return r;
  });

  const reportOutcome = (o: AutoOutcome) => {
    if (o.status === 'created') toast.success(ar.backup.autoCreated);
    else if (o.status === 'already-done') toast.info(ar.backup.autoAlready);
    else if (o.status === 'disabled') toast.info(ar.backup.autoDisabled);
    else if (o.status === 'no-access') toast.warning(ar.backup.autoNoAccess);
    else toast.error(`${ar.backup.checkFailed}: ${o.error}`);
    if ((o.status === 'created' || o.status === 'already-done') && o.cleanup.deleted.length) toast.info(`${ar.backup.cleanedPrefix} ${o.cleanup.deleted.length.toLocaleString('ar-EG')}`);
  };
  const checkNow = () => op.guard(async () => { const o = await runAutoBackupIfDue(db, store, todayIso()); reportOutcome(o); reload(); });
  const chooseFolder = () => op.guard(async () => {
    if (!store.requestAccess) return;
    let res: 'granted' | 'cancelled' | 'wrong-folder';
    try { res = await store.requestAccess(); } catch (e) { toast.error(`${ar.backup.folderFailed}: ${errText(e)}`); return; }
    if (res === 'cancelled') { toast.info(ar.backup.folderCancelled); return; }
    if (res === 'wrong-folder') { toast.warning(ar.backup.wrongFolder, { duration: 10000 }); return; }
    toast.success(ar.backup.folderConnected);
    reportOutcome(await runAutoBackupIfDue(db, store, todayIso())); // existing backups are discovered; today's is created only if there is no valid one
    reload();
  });

  const prepare = (raw: string, passphrase?: string) => prep.guard(async () => {
    setErr('');
    try {
      const text = await openBackupText(raw, passphrase);
      const { summary } = await validateBackup(db, text); setNeedPass(null); setPending({ text, when: dateLabel(summary.createdAt.slice(0, 10)) });
    } catch (e) {
      if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'BACKUP_NEEDS_PASSPHRASE') setNeedPass(raw); else setErr(errText(e));
    }
  });
  const pick = async (f: File | undefined) => { if (f) await prepare(await f.text()); };
  const fromAuto = (f: AutoFileInfo) => op.guard(async () => { try { await prepare(await store.read(f.name)); } catch (e) { setErr(errText(e)); } });
  const shareAuto = (f: AutoFileInfo) => op.guard(async () => {
    const r = await toast.run(async () => { const text = await store.read(f.name); await validateBackup(db, text); return shareBackupFile(text, f.name, ar.backup.title); }, { loading: ar.fb.exporting, error: ar.backup.shareFailed });
    if (r.ok) { if (r.value === 'cancelled') toast.info(ar.backup.shareCancelled); else if (r.value === 'shared') toast.info(ar.backup.shareOpened); else toast.success(ar.backup.exportDownloaded); }
  });
  const saveAuto = (f: AutoFileInfo) => op.guard(async () => {
    const r = await toast.run(async () => { const text = await store.read(f.name); await validateBackup(db, text); return exportBackupAs(text, f.name); }, { loading: ar.fb.exporting, error: ar.fb.backupFailed, success: o => (o.kind === 'saved' ? ar.backup.exported : o.kind === 'downloaded' ? ar.backup.exportDownloaded : '') });
    if (r.ok && r.value.kind === 'cancelled') toast.info(ar.backup.exportCancelled);
  });

  return (
    <>
      <section className="card">
        <h2>{ar.backup.title}</h2>
        <p className="notice">{ar.backup.warn}</p>
        <h3>{ar.backup.manualTitle}</h3>
        <p className="muted small">{ar.backup.manualNote}</p>
        <p>{ar.backup.lastExported}: <strong>{info.data?.last ? dateLabel(info.data.last.slice(0, 10)) : ar.backup.never}</strong></p>
        <Field label={ar.backup.passTitle} hint={ar.backup.passHint}><input type="password" autoComplete="new-password" value={pass} onChange={e => setPass(e.target.value)} /></Field>
        <div className="actions">
          <button className="btn" disabled={op.busy} onClick={() => void exportFresh()}>{ar.backup.exportNow}</button>
          <button className="btn wa" disabled={op.busy} onClick={() => void shareFresh()}>{ar.backup.shareNow}</button>
        </div>
        <hr />
        <Field label={ar.backup.restore}><input type="file" accept=".json,application/json" aria-label={ar.backup.pick} onChange={e => void pick(e.target.files?.[0])} /></Field>
        <Collapse open={needPass !== null}><p className="notice">{ar.backup.passNeeded}</p>
          <Field label={ar.backup.passRestore}><input type="password" value={restorePass} onChange={e => setRestorePass(e.target.value)} /></Field>
          <button className="btn" disabled={prep.busy} onClick={() => needPass !== null && void prepare(needPass, restorePass)}>{ar.backup.cont}</button></Collapse>
        <ErrorBox message={err} />
      </section>

      <section className="card" aria-label={ar.backup.autoTitle}>
        <h3>{ar.backup.autoTitle}</h3>
        <label className="check"><input type="checkbox" checked={info.data?.on ?? true} disabled={auto.busy} onChange={e => void toggleAuto(e.target.checked)} /> {ar.backup.autoOn}</label>
        <div className="kv"><span className="muted">{ar.backup.location}</span><strong dir="ltr">{store.userVisible ? 'Download/Tawze3/AutoBackup' : store.location}</strong></div>
        {store.userVisible && <p className="muted small">{ar.backup.locationPath}</p>}
        {!store.userVisible && <p className="notice">{ar.backup.browserNote}</p>}
        {store.userVisible && folder !== 'ready' && info.data && <p className="notice" role="status">{folderText[folder]}</p>}
        {store.userVisible && folder === 'ready' && info.data && <p className="muted small">{ar.backup.folderReady}</p>}
        {store.requestAccess && info.data && (
          <>
            {folder !== 'ready' && <p className="muted small">{ar.backup.pickHelp}</p>}
            <div className="actions"><button className={folder === 'ready' ? 'btn ghost small' : 'btn'} disabled={op.busy} onClick={() => void chooseFolder()}>
              {folder === 'ready' ? ar.backup.changeFolder : folder === 'not-configured' ? ar.backup.chooseFolder : ar.backup.reconnect}</button></div>
          </>
        )}
        <p>{ar.backup.lastAuto}: <strong>{lastValid ? dateLabel(lastValid.date) : ar.backup.never}</strong></p>
        {info.data?.err ? <ErrorBox message={`${ar.backup.autoError}: ${info.data.err}`} /> : null}
        {info.data?.auto.error ? <ErrorBox message={info.data.auto.error} /> : null}
        {folder === 'ready' && <div className="actions"><button className="btn ghost small" disabled={op.busy} onClick={() => void checkNow()}>{ar.backup.checkNow}</button></div>}
        {info.loading && <p className="muted small">{ar.backup.loading}</p>}
        <ul className="list tight">
          {info.data && folder === 'ready' && files.length === 0 && <li className="muted center-text">{ar.backup.autoNone}</li>}
          {files.map(f => (
            <li key={f.name} className="row static"><span className="row-main"><strong>{dateLabel(f.date)}</strong>
              <span className="muted small">{kb(f.size)} · <span dir="ltr">{f.name}</span></span>
              {f.kind !== 'valid' && <span className="muted small">{f.kind === 'corrupt' || f.kind === 'unreadable' ? ar.backup.corruptNote : null}{f.reason ? ` (${f.reason})` : ''}</span>}</span>
              <span className="row-end"><span className={`chip ${f.kind === 'valid' ? 'ok' : 'warn'}`}>{kindLabel(f.kind)}</span>
                {f.kind === 'valid' && <span className="actions">
                  <button className="btn ghost small" disabled={op.busy} onClick={() => void shareAuto(f)}>{ar.backup.share}</button>
                  <button className="btn ghost small" disabled={op.busy} onClick={() => void saveAuto(f)}>{ar.backup.saveAs}</button>
                  <button className="btn ghost small" disabled={op.busy} onClick={() => void fromAuto(f)}>{ar.backup.restoreThis}</button></span>}
              </span></li>))}
        </ul>
        <p className="muted small">{ar.backup.autoNote}</p>
      </section>
      {pending && <ConfirmDialog title={ar.backup.restore} danger confirmLabel={ar.backup.confirmRestore} message={`${ar.backup.restoreAsk} (${ar.backup.contains}: ${pending.when})`}
        onCancel={() => setPending(null)}
        onConfirm={async () => {
          const where: { v: 'folder' | 'private' | 'download' } = { v: 'download' };
          const r = await toast.run(() => restoreBackup(db, pending.text, async safety => { where.v = await saveSafetyCopy(safety, stamp()); }),
            { loading: ar.fb.restoring, success: ar.backup.restoreOk, error: ar.fb.restoreFailed });
          setPending(null);
          if (r.ok) { if (where.v === 'folder') toast.info(ar.backup.safetyFolder); else if (where.v === 'private') toast.warning(ar.backup.safetyPrivate); reload(); }
        }} />}
    </>
  );
}
