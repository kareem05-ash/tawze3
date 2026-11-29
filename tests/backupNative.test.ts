import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  native: true,
  plugin: { pickBackupDirectory: vi.fn(), getDirectoryStatus: vi.fn(), listFiles: vi.fn(), readFile: vi.fn(), createFile: vi.fn(), removeFile: vi.fn(), exportFile: vi.fn() },
  fs: { writeFile: vi.fn(), getUri: vi.fn(), readdir: vi.fn(), deleteFile: vi.fn() },
  share: vi.fn(), download: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => h.native }, registerPlugin: () => h.plugin }));
vi.mock('@capacitor/filesystem', () => ({ Filesystem: h.fs, Directory: { Cache: 'CACHE', Data: 'DATA' }, Encoding: { UTF8: 'utf8' } }));
vi.mock('@capacitor/share', () => ({ Share: { share: h.share } }));
vi.mock('../src/export/deliver', () => ({ downloadBlob: h.download }));
import { exportBackupAs } from '../src/export/backupExport';
import { shareBackupFile, cleanupShareTemp, SHARE_DIR } from '../src/export/backupShare';
import { saveSafetyCopy } from '../src/export/safetyCopy';
import { nativeBackupStore } from '../src/db/backupStores';

beforeEach(() => { h.native = true; for (const f of [...Object.values(h.plugin), ...Object.values(h.fs), h.share, h.download]) f.mockReset(); });

describe('manual export uses the native Save-as screen', () => {
  it('hands the text and the suggested name to ACTION_CREATE_DOCUMENT and reports the saved name', async () => {
    h.plugin.exportFile.mockResolvedValue({ cancelled: false, name: 'mine.json', size: 4 });
    expect(await exportBackupAs('DATA', 'tawze3-backup-x.json')).toEqual({ kind: 'saved', name: 'mine.json' });
    expect(h.plugin.exportFile).toHaveBeenCalledWith({ name: 'tawze3-backup-x.json', text: 'DATA' }); expect(h.download).not.toHaveBeenCalled(); expect(h.fs.writeFile).not.toHaveBeenCalled();
  });
  it('cancelling is an outcome, not an error', async () => {
    h.plugin.exportFile.mockResolvedValue({ cancelled: true }); expect(await exportBackupAs('D', 'n.json')).toEqual({ kind: 'cancelled' });
  });
  it('if the native screen fails there is NO silent fixed-path fallback: the error surfaces', async () => {
    h.plugin.exportFile.mockRejectedValue(new Error('"TawzeStorage" plugin is not implemented on android'));
    await expect(exportBackupAs('D', 'n.json')).rejects.toThrow(/not implemented/); expect(h.download).not.toHaveBeenCalled(); expect(h.fs.writeFile).not.toHaveBeenCalled();
  });
  it('browser development falls back to a normal download (never on Android)', async () => {
    h.native = false; expect(await exportBackupAs('D', 'n.json')).toEqual({ kind: 'downloaded' }); expect(h.download).toHaveBeenCalledOnce();
  });
});

describe('native share', () => {
  beforeEach(() => { h.fs.readdir.mockResolvedValue({ files: [] }); h.fs.getUri.mockResolvedValue({ uri: 'file:///data/user/0/com.tawze3.app/cache/share/b.json' }); h.fs.writeFile.mockResolvedValue({}); });
  it('writes the REAL backup text to cache/share and opens the share sheet with that file (FileProvider turns it into a content URI)', async () => {
    h.share.mockResolvedValue({ activityType: 'com.whatsapp' });
    expect(await shareBackupFile('REAL-BACKUP', 'b.json', 'Tawze3')).toBe('shared');
    expect(h.fs.writeFile).toHaveBeenCalledWith({ path: `${SHARE_DIR}/b.json`, data: 'REAL-BACKUP', directory: 'CACHE', encoding: 'utf8', recursive: true });
    expect(h.share).toHaveBeenCalledWith(expect.objectContaining({ files: ['file:///data/user/0/com.tawze3.app/cache/share/b.json'] }));
    expect(h.fs.deleteFile).not.toHaveBeenCalled();                                              // not deleted while the target app may still read it
  });
  it('cancelling the sheet is not an error; any other failure is', async () => {
    h.share.mockRejectedValueOnce(new Error('Share canceled')); expect(await shareBackupFile('T', 'b.json', 't')).toBe('cancelled');
    h.share.mockRejectedValueOnce(new Error('boom')); await expect(shareBackupFile('T', 'b.json', 't')).rejects.toThrow('boom');
  });
  it('removes leftovers of earlier shares — only inside cache/share', async () => {
    h.fs.readdir.mockResolvedValue({ files: [{ name: 'old1.json' }, { name: 'old2.json' }] }); h.fs.deleteFile.mockResolvedValue(undefined); h.share.mockResolvedValue({});
    await shareBackupFile('T', 'b.json', 't');
    expect(h.fs.readdir).toHaveBeenCalledWith({ path: SHARE_DIR, directory: 'CACHE' });
    expect(h.fs.deleteFile.mock.calls.map(c => c[0])).toEqual([{ path: 'share/old1.json', directory: 'CACHE' }, { path: 'share/old2.json', directory: 'CACHE' }]);
    expect(h.plugin.removeFile).not.toHaveBeenCalled();                                         // the backup folder is never involved
  });
  it('cleanup tolerates a missing directory and does nothing outside Android', async () => {
    h.fs.readdir.mockRejectedValue(new Error('no dir')); await expect(cleanupShareTemp()).resolves.toBeUndefined();
    h.native = false; h.fs.readdir.mockClear(); await cleanupShareTemp(); expect(h.fs.readdir).not.toHaveBeenCalled();
  });
});

describe('native auto-backup store (SAF plugin wrapper)', () => {
  it('maps plugin state, and reports "unsupported" instead of crashing when the plugin is missing', async () => {
    h.plugin.getDirectoryStatus.mockResolvedValue({ state: 'revoked', label: 'x' }); expect(await nativeBackupStore.status()).toBe('revoked');
    h.plugin.getDirectoryStatus.mockRejectedValue(new Error('not implemented')); expect(await nativeBackupStore.status()).toBe('unsupported');
  });
  it('remove refuses anything that is not an automatic backup name, before reaching the plugin', async () => {
    for (const n of ['manual.json', 'tawze3-backup-2026-11-25-10-00-00.json', 'tawze3-before-restore-1.json', '../x.json']) await expect(nativeBackupStore.remove(n)).rejects.toThrow();
    expect(h.plugin.removeFile).not.toHaveBeenCalled();
    h.plugin.removeFile.mockResolvedValue(undefined); await nativeBackupStore.remove('tawze3-backup-2026-11-25.json'); expect(h.plugin.removeFile).toHaveBeenCalledWith({ name: 'tawze3-backup-2026-11-25.json' });
  });
  it('requestAccess maps cancel / wrong folder / granted', async () => {
    h.plugin.pickBackupDirectory.mockResolvedValueOnce({ cancelled: true }).mockResolvedValueOnce({ cancelled: false, wrongFolder: true }).mockResolvedValueOnce({ cancelled: false, wrongFolder: false });
    expect(await nativeBackupStore.requestAccess!()).toBe('cancelled'); expect(await nativeBackupStore.requestAccess!()).toBe('wrong-folder'); expect(await nativeBackupStore.requestAccess!()).toBe('granted');
  });
  it('create/read/list pass through the plugin unchanged', async () => {
    h.plugin.createFile.mockResolvedValue({ name: 'tawze3-backup-2026-11-25 (1).json', size: 3 }); expect(await nativeBackupStore.create('tawze3-backup-2026-11-25.json', 'abc')).toEqual({ name: 'tawze3-backup-2026-11-25 (1).json', size: 3 });
    h.plugin.readFile.mockResolvedValue({ text: 'abc' }); expect(await nativeBackupStore.read('f')).toBe('abc');
    h.plugin.listFiles.mockResolvedValue({ files: [{ name: 'a', size: 1, modified: 0 }] }); expect(await nativeBackupStore.list()).toEqual([{ name: 'a', size: 1, modified: undefined }]);
  });
});

describe('restore safety copy', () => {
  it('goes to the visible backup folder when it is accessible, under a name automatic cleanup never touches', async () => {
    h.plugin.getDirectoryStatus.mockResolvedValue({ state: 'ready', label: '' }); h.plugin.createFile.mockResolvedValue({ name: 'n', size: 1 });
    expect(await saveSafetyCopy('SAFE', '2026-11-29-10-00-00')).toBe('folder');
    expect(h.plugin.createFile).toHaveBeenCalledWith({ name: 'tawze3-before-restore-2026-11-29-10-00-00.json', text: 'SAFE' });
  });
  it('otherwise it is written to app-private storage and the caller is told (restore is not blocked, nothing is silently lost)', async () => {
    h.plugin.getDirectoryStatus.mockResolvedValue({ state: 'revoked', label: '' }); h.fs.writeFile.mockResolvedValue({});
    expect(await saveSafetyCopy('SAFE', 's')).toBe('private'); expect(h.fs.writeFile).toHaveBeenCalledWith(expect.objectContaining({ directory: 'DATA', data: 'SAFE' }));
  });
  it('browser development downloads it', async () => { h.native = false; expect(await saveSafetyCopy('S', 's')).toBe('download'); expect(h.download).toHaveBeenCalled(); });
});
