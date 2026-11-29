// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SqlJsDb } from '../src/db/sqljsAdapter';
import { migrate } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import * as S from '../src/services';
import { MemStore } from './helpers/memStore';

const h = vi.hoisted(() => ({ store: null as unknown, exportAs: vi.fn(), share: vi.fn(), safety: vi.fn() }));
vi.mock('../src/db/backupStores', () => ({ getBackupStore: () => h.store, idbBackupStore: {}, nativeBackupStore: {} }));
vi.mock('../src/export/backupExport', () => ({ exportBackupAs: h.exportAs }));
vi.mock('../src/export/backupShare', () => ({ shareBackupFile: h.share, cleanupShareTemp: vi.fn(async () => {}) }));
vi.mock('../src/export/safetyCopy', () => ({ saveSafetyCopy: h.safety }));
import { DbProvider } from '../src/ui/DbProvider';
import { ThemeProvider } from '../src/ui/theme';
import { Shell } from '../src/ui/Shell';
import { ar } from '../src/i18n/ar';
import { todayIso } from '../src/ui/format';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
const wasm = readFileSync('node_modules/sql.js/dist/sql-wasm.wasm');
let db: SqlJsDb; let store: MemStore;
const app = () => render(<ThemeProvider><DbProvider open={async () => ({ db, version: MIGRATIONS.length })}><Shell /></DbProvider></ThemeProvider>);
const nav = async (hash: string) => { await act(async () => { location.hash = hash; await new Promise(r => setTimeout(r, 30)); }); };

beforeEach(async () => {
  db = await SqlJsDb.open(undefined, { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer });
  await migrate(db, MIGRATIONS); await S.createParty(db, { kind: 'customer', name: 'عميل' });
  store = new MemStore(); h.store = store; h.exportAs.mockReset(); h.share.mockReset(); h.safety.mockReset(); h.safety.mockResolvedValue('folder'); location.hash = '';
});
afterEach(() => { cleanup(); location.hash = ''; });

describe('More menu', () => {
  it('has exactly one backup entry and no "coming soon" placeholder; it opens the working backup page', async () => {
    location.hash = '#more'; app();
    const list = await screen.findByText(ar.more.products);
    const links = [...list.closest('ul')!.querySelectorAll('a.row')].map(a => a.getAttribute('href'));
    expect(links).toEqual(['#more/products', '#more/settings', '#more/backup', '#more/reports']);
    expect(screen.queryByText('قريباً')).toBeNull(); expect(screen.getAllByText(ar.more.backup)).toHaveLength(1);
    expect(list.closest('ul')!.querySelector('.row.static')).toBeNull();
    await userEvent.click(screen.getByText(ar.more.backup));
    expect(await screen.findByText(ar.backup.autoTitle)).toBeTruthy();
    await nav('#more'); expect(await screen.findByText(ar.more.products)).toBeTruthy();   // back to the menu still works
  });
  it('the source no longer contains the placeholder string or its i18n key', () => {
    expect(readFileSync('src/ui/pages/More.tsx', 'utf8')).not.toContain('soon'); expect(readFileSync('src/i18n/ar.ts', 'utf8')).not.toContain("soon:");
  });
});

describe('backup page: automatic backups', () => {
  it('shows the folder, the file created on startup (valid, with date and size) and clearly separates manual export', async () => {
    location.hash = '#more/backup'; app();
    expect(await screen.findByText(ar.backup.manualTitle)).toBeTruthy(); expect(screen.getByText(ar.backup.autoTitle)).toBeTruthy();
    expect(screen.getAllByText('Download/Tawze3/AutoBackup').length).toBeGreaterThan(0);
    await waitFor(() => expect(store.autos()).toEqual([`tawze3-backup-${todayIso()}.json`]));
    expect(await screen.findByText(ar.backup.valid)).toBeTruthy();
  });
  it('never claims a backup exists when none was created (empty state, folder not connected)', async () => {
    store.folder = 'not-configured'; (store as unknown as { requestAccess: unknown }).requestAccess = vi.fn(async () => 'cancelled');
    location.hash = '#more/backup'; app();
    expect(await screen.findByText(ar.backup.folderNone)).toBeTruthy(); expect(screen.queryByText(ar.backup.valid)).toBeNull();
    expect(screen.getAllByText(ar.backup.never, { selector: 'strong' })).toHaveLength(2); expect(store.creates).toBe(0);
    expect(screen.getByRole('button', { name: ar.backup.chooseFolder })).toBeTruthy();
  });
  it('revoked access (e.g. after reinstall): explains, offers reconnect, deletes nothing, and after reconnecting discovers existing backups', async () => {
    for (const d of ['01', '02', '03']) store.files.set(`tawze3-backup-2026-11-${d}.json`, (await S.createBackup(db)).text);
    store.folder = 'revoked';
    (store as unknown as { requestAccess: () => Promise<string> }).requestAccess = vi.fn(async () => { store.folder = 'ready'; return 'granted'; });
    location.hash = '#more/backup'; app();
    expect(await screen.findByText(ar.backup.folderRevoked)).toBeTruthy(); expect(store.removed).toEqual([]); expect(store.files.size).toBe(3);
    await userEvent.click(screen.getByRole('button', { name: ar.backup.reconnect }));
    await waitFor(() => expect(screen.getAllByText(ar.backup.valid).length).toBe(4));          // 3 discovered + today's new one
    expect(store.removed).toEqual([]); expect(screen.queryByText(ar.backup.folderRevoked)).toBeNull();
  });
  it('a wrong folder choice is rejected with an explanation and changes nothing', async () => {
    store.folder = 'not-configured'; (store as unknown as { requestAccess: unknown }).requestAccess = vi.fn(async () => 'wrong-folder');
    location.hash = '#more/backup'; app();
    await userEvent.click(await screen.findByRole('button', { name: ar.backup.chooseFolder }));
    expect(await screen.findByText(ar.backup.wrongFolder)).toBeTruthy(); expect(screen.getByText(ar.backup.folderNone)).toBeTruthy(); expect(store.files.size).toBe(0);
  });
  it('a corrupted file is reported with a note, offers no restore/share, and is NOT deleted', async () => {
    store.files.set('tawze3-backup-2026-11-01.json', '{"format":"tawze3-backup","tru');
    location.hash = '#more/backup'; app();
    expect(await screen.findByText(ar.backup.corrupt)).toBeTruthy(); expect(screen.getByText(new RegExp(ar.backup.corruptNote.slice(0, 20)))).toBeTruthy();
    const row = screen.getByText('tawze3-backup-2026-11-01.json').closest('li')!; expect(within(row).queryByText(ar.backup.restoreThis)).toBeNull(); expect(within(row).queryByText(ar.backup.share)).toBeNull();
    expect(store.files.has('tawze3-backup-2026-11-01.json')).toBe(true); expect(store.removed).toEqual([]);
  });
  it('navigating between pages does not trigger more backups', async () => {
    location.hash = '#more/backup'; app(); await waitFor(() => expect(store.creates).toBe(1));
    const lists = store.lists;
    for (const h2 of ['#home', '#sales', '#parties', '#purchases', '#more', '#sales/new', '#more/reports']) await nav(h2);
    expect(store.creates).toBe(1); expect(store.lists).toBe(lists);                              // not even a folder listing
  });
  it('restore from an automatic backup takes a safety copy first and reports where it went', async () => {
    location.hash = '#more/backup'; app();
    await waitFor(() => expect(store.autos()).toHaveLength(1));                                 // the startup backup exists before the data changes
    await S.createParty(db, { kind: 'customer', name: 'بعد' });
    await userEvent.click(await screen.findByText(ar.backup.restoreThis));
    const dlg = await screen.findByRole('dialog'); await userEvent.click(within(dlg).getByText(ar.backup.confirmRestore));
    await waitFor(async () => expect((await S.listParties(db)).map(p => p.name)).toEqual(['عميل']));
    expect(h.safety).toHaveBeenCalledOnce(); expect(await screen.findByText(ar.backup.safetyFolder)).toBeTruthy();
  });
});

describe('backup page: manual export and sharing', () => {
  it('export hands a COMPLETE, valid, restorable backup to the save-as dialog; success is reported', async () => {
    h.exportAs.mockResolvedValue({ kind: 'saved', name: 'x.json' });
    location.hash = '#more/backup'; app();
    await userEvent.click(await screen.findByRole('button', { name: ar.backup.exportNow }));
    await waitFor(() => expect(h.exportAs).toHaveBeenCalledOnce());
    const [text, name] = h.exportAs.mock.calls[0] as [string, string]; expect(name).toMatch(/^tawze3-backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json$/);
    const { summary } = await S.validateBackup(db, text); expect(summary.counts.parties).toBe(1);
    expect(await screen.findByText(ar.backup.exported)).toBeTruthy();
    expect(S.parseAutoName(name)).toBeNull();                                                   // manual names can never match the automatic-cleanup pattern
  });
  it('cancelling the save dialog is not an error', async () => {
    h.exportAs.mockResolvedValue({ kind: 'cancelled' });
    location.hash = '#more/backup'; app();
    await userEvent.click(await screen.findByRole('button', { name: ar.backup.exportNow }));
    expect(await screen.findByText(ar.backup.exportCancelled)).toBeTruthy(); expect(screen.queryByText(new RegExp(ar.fb.backupFailed))).toBeNull();
    expect(await S.lastBackupAt(db)).toBeUndefined();                                          // a cancelled export is not recorded as a backup
  });
  it('a failing export shows an error and does not record a backup', async () => {
    h.exportAs.mockRejectedValue(new Error('no destination'));
    location.hash = '#more/backup'; app();
    await userEvent.click(await screen.findByRole('button', { name: ar.backup.exportNow }));
    expect(await screen.findByText(new RegExp(ar.fb.backupFailed))).toBeTruthy(); expect(await S.lastBackupAt(db)).toBeUndefined();
  });
  it('encrypted export: the file handed over is not plain data and carries the .enc name', async () => {
    h.exportAs.mockResolvedValue({ kind: 'saved', name: 'x' });
    location.hash = '#more/backup'; app();
    await userEvent.type(await screen.findByLabelText(new RegExp(ar.backup.passTitle.slice(0, 12))), 'secret12');
    await userEvent.click(screen.getByRole('button', { name: ar.backup.exportNow }));
    await waitFor(() => expect(h.exportAs).toHaveBeenCalled());
    const [text, name] = h.exportAs.mock.calls[0] as [string, string]; expect(name).toMatch(/\.enc\.json$/); expect(text).not.toContain('"parties"'); expect(S.isEncryptedBackup(text)).toBe(true);
  });
  it('"share a new backup" passes a real backup file to the share sheet; cancel and unavailable targets are handled', async () => {
    h.share.mockResolvedValueOnce('shared').mockResolvedValueOnce('cancelled').mockRejectedValueOnce(new Error('no app'));
    location.hash = '#more/backup'; app();
    const btn = await screen.findByRole('button', { name: ar.backup.shareNow });
    await userEvent.click(btn); expect(await screen.findByText(ar.backup.shareOpened)).toBeTruthy();
    const [text, name] = h.share.mock.calls[0] as [string, string]; await S.validateBackup(db, text); expect(name).toMatch(/^tawze3-backup-.*\.json$/);
    await userEvent.click(btn); expect(await screen.findByText(ar.backup.shareCancelled)).toBeTruthy();
    await userEvent.click(btn); expect(await screen.findByText(new RegExp(ar.backup.shareFailed))).toBeTruthy();
  });
  it('sharing an existing automatic backup validates it first and shares that exact file content', async () => {
    h.share.mockResolvedValue('shared');
    location.hash = '#more/backup'; app();
    await userEvent.click(await screen.findByText(ar.backup.share));
    await waitFor(() => expect(h.share).toHaveBeenCalledOnce());
    const [text, name] = h.share.mock.calls[0] as [string, string]; expect(name).toBe(`tawze3-backup-${todayIso()}.json`); expect(text).toBe(store.files.get(name));
    expect(store.removed).toEqual([]);                                                          // sharing never deletes retained backups
  });
  it('buttons are disabled while an operation runs (no duplicate export)', async () => {
    let release: (v: { kind: 'saved'; name: string }) => void = () => {}; h.exportAs.mockImplementation(() => new Promise(r => { release = r; }));
    location.hash = '#more/backup'; app();
    const btn = await screen.findByRole('button', { name: ar.backup.exportNow });
    await userEvent.click(btn); await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(true));
    await userEvent.click(btn); expect(h.exportAs).toHaveBeenCalledOnce();
    await act(async () => { release({ kind: 'saved', name: 'x' }); }); await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
  });
});
