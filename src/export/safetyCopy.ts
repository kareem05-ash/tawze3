import { Capacitor } from '@capacitor/core';
import { getBackupStore } from '../db/backupStores';
import { downloadBlob } from './deliver';

/**
 * Copy of the CURRENT data taken right before a restore replaces it. Returns where it went, so the UI can tell the user.
 * Android: the visible backup folder when it is accessible (a file name that automatic cleanup never touches); otherwise the app's
 * private folder (the restore must not be blocked, and the user is told it is private). Browser: a download.
 */
export async function saveSafetyCopy(text: string, stamp: string): Promise<'folder' | 'private' | 'download'> {
  const name = `tawze3-before-restore-${stamp}.json`;
  if (!Capacitor.isNativePlatform()) { downloadBlob(new Blob([text], { type: 'application/json' }), name); return 'download'; }
  const store = getBackupStore();
  if ((await store.status()) === 'ready') { try { await store.create(name, text); return 'folder'; } catch { /* fall through to private storage */ } }
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  await Filesystem.writeFile({ path: `safety/${name}`, data: text, directory: Directory.Data, encoding: Encoding.UTF8, recursive: true });
  return 'private';
}
