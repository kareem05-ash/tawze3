import { useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { getBackupStore } from '../db/backupStores';
import { cleanupShareTemp } from '../export/backupShare';
import { runAutoBackupIfDue } from '../services';
import { useReadyDb } from './DbProvider';
import { todayIso } from './format';

export const AUTO_BACKUP_EVENT = 'tawze3:auto-backup-finished';

/**
 * Checks whether today's automatic backup is due: once when the app starts and when it comes back to the foreground. No timers
 * (nothing runs while the app is closed) and no route/navigation hooks. Overlapping triggers are collapsed by runAutoBackupIfDue
 * (one shared in-flight run) and by the per-day verification memo, so repeated resumes cost one folder listing at most.
 */
export function AutoBackupRunner() {
  const { db } = useReadyDb();
  useEffect(() => {
    const store = getBackupStore(); let alive = true;
    const attempt = () => { void runAutoBackupIfDue(db, store, todayIso()).then(o => { if (alive) window.dispatchEvent(new CustomEvent(AUTO_BACKUP_EVENT, { detail: o })); }); };
    void cleanupShareTemp().catch(() => {});   // leftovers of an earlier share sheet (cache/share only; never backups)
    attempt();
    let remove = () => {};
    if (Capacitor.isNativePlatform()) {
      let handle: { remove: () => Promise<void> } | undefined;
      void import('@capacitor/app').then(async ({ App }) => {
        const h = await App.addListener('appStateChange', s => { if (s.isActive) attempt(); });
        if (alive) handle = h; else void h.remove();
      });
      remove = () => { void handle?.remove(); };
    } else {
      const vis = () => { if (document.visibilityState === 'visible') attempt(); };
      document.addEventListener('visibilitychange', vis); remove = () => document.removeEventListener('visibilitychange', vis);
    }
    return () => { alive = false; remove(); };
  }, [db]);
  return null;
}
