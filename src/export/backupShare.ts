import { Capacitor } from '@capacitor/core';
import { downloadBlob } from './deliver';

export type ShareOutcome = 'shared' | 'downloaded' | 'cancelled';
/** Temporary copies live ONLY here (app cache). This directory is never the backup folder, so cleaning it cannot delete a backup. */
export const SHARE_DIR = 'share';

/**
 * Shares a backup file through the Android share sheet (WhatsApp, Drive, Gmail, ...). The Capacitor Share plugin converts the cache file
 * into a content:// URI through the app's FileProvider (read grant for the chosen app only); no file:// path leaves the app and nothing
 * is sent automatically — the user confirms inside the target app. The temporary copy is NOT deleted right after the sheet closes
 * (the target app may still be reading it); it is removed before the next share and at the next app start.
 */
export async function shareBackupFile(text: string, filename: string, title: string): Promise<ShareOutcome> {
  if (Capacitor.isNativePlatform()) {
    const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
    await cleanupShareTemp();
    await Filesystem.writeFile({ path: `${SHARE_DIR}/${filename}`, data: text, directory: Directory.Cache, encoding: Encoding.UTF8, recursive: true });
    const { uri } = await Filesystem.getUri({ path: `${SHARE_DIR}/${filename}`, directory: Directory.Cache });
    try { await Share.share({ title, files: [uri], dialogTitle: title }); return 'shared'; }
    catch (e) { if (/cancel/i.test(String(e))) return 'cancelled'; throw e; }
  }
  const file = new File([text], filename, { type: 'application/json' });
  if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title }); return 'shared'; }
    catch (e) { if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled'; }
  }
  downloadBlob(new Blob([text], { type: 'application/json' }), filename);
  return 'downloaded';
}

/** Removes leftovers of earlier shares from cache/share. Touches nothing outside that directory. Native only. */
export async function cleanupShareTemp(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  let names: string[];
  try { names = (await Filesystem.readdir({ path: SHARE_DIR, directory: Directory.Cache })).files.map(f => f.name); } catch { return; } // directory does not exist yet
  for (const n of names) { try { await Filesystem.deleteFile({ path: `${SHARE_DIR}/${n}`, directory: Directory.Cache }); } catch { /* already gone */ } }
}
