import { Capacitor } from '@capacitor/core';
import { AUTO_FOLDER_LABEL, parseAutoName, uniqueName, type AutoBackupStore, type FolderState } from '../services/autoBackup';
import { TawzeStorage } from '../native/tawzeStorage';

/**
 * Android: the user-chosen PUBLIC folder  Download/Tawze3/AutoBackup  through the Storage Access Framework (see TawzeStoragePlugin.java).
 * No storage permission is requested. The folder grant is persisted across restarts; Android drops it on uninstall, in which case
 * status() reports 'revoked' and the user re-selects the SAME folder to reconnect to the backups that are still there.
 * There is deliberately NO private-storage fallback: a silent fallback would defeat the purpose (backups that survive a reinstall).
 */
export const nativeBackupStore: AutoBackupStore = {
  location: AUTO_FOLDER_LABEL, userVisible: true,
  async status(): Promise<FolderState> { try { return (await TawzeStorage.getDirectoryStatus()).state; } catch { return 'unsupported'; } },
  async list() { return (await TawzeStorage.listFiles()).files.map(f => ({ name: f.name, size: f.size, modified: f.modified || undefined })); },
  async read(name) { return (await TawzeStorage.readFile({ name })).text; },
  create: (name, text) => TawzeStorage.createFile({ name, text }),
  async remove(name) { if (!parseAutoName(name)) throw new Error('refusing to delete a file that is not an automatic backup'); await TawzeStorage.removeFile({ name }); },
  async requestAccess() {
    const r = await TawzeStorage.pickBackupDirectory();
    return r.cancelled ? 'cancelled' : r.wrongFolder ? 'wrong-folder' : 'granted';
  },
};

// ---- browser development store (IndexedDB). NOT user-visible; only so the app and tests run outside Android. ----------------------
const DB = 'tawze3-backups', STORE = 'files';
const idb = (): Promise<IDBDatabase> => new Promise((res, rej) => { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore(STORE); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const run = async <T,>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const d = await idb();
  try { return await new Promise<T>((res, rej) => { const t = d.transaction(STORE, mode); const rq = f(t.objectStore(STORE)); t.oncomplete = () => res(rq.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); } finally { d.close(); }
};
export const idbBackupStore: AutoBackupStore = {
  location: 'browser (development)', userVisible: false,
  status: async () => 'ready',
  list: async () => { const keys = await run('readonly', s => s.getAllKeys()); const out: { name: string; size: number }[] = []; for (const k of keys) { const t = await run<string>('readonly', s => s.get(k) as IDBRequest<string>); out.push({ name: String(k), size: t.length }); } return out; },
  read: async name => { const t = await run<string | undefined>('readonly', s => s.get(name) as IDBRequest<string | undefined>); if (t === undefined) throw new Error('File not found'); return t; },
  create: async (name, text) => {
    const names = (await run('readonly', s => s.getAllKeys())).map(String); const real = uniqueName(names, name);
    await run('readwrite', s => s.add(text, real)); // add (not put): can never overwrite
    return { name: real, size: text.length };
  },
  remove: async name => { if (!parseAutoName(name)) throw new Error('refusing to delete a file that is not an automatic backup'); await run('readwrite', s => s.delete(name)); },
};

export const getBackupStore = (): AutoBackupStore => (Capacitor.isNativePlatform() ? nativeBackupStore : idbBackupStore);
