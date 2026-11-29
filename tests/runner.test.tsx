// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor, act } from '@testing-library/react';
import { SqlJsDb } from '../src/db/sqljsAdapter';
import { migrate } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import { MemStore } from './helpers/memStore';

const h = vi.hoisted(() => ({ store: null as unknown, cb: null as null | ((s: { isActive: boolean }) => void), removed: 0, native: true }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => h.native }, registerPlugin: () => ({}) }));
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn(async (_e: string, cb: (s: { isActive: boolean }) => void) => { h.cb = cb; return { remove: async () => { h.removed++; } }; }) } }));
vi.mock('../src/db/backupStores', () => ({ getBackupStore: () => h.store }));
vi.mock('../src/export/backupShare', () => ({ cleanupShareTemp: vi.fn(async () => {}) }));
import { DbProvider } from '../src/ui/DbProvider';
import { AutoBackupRunner } from '../src/ui/AutoBackupRunner';

const wasm = readFileSync('node_modules/sql.js/dist/sql-wasm.wasm');
let db: SqlJsDb; let store: MemStore;
beforeEach(async () => {
  db = await SqlJsDb.open(undefined, { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer }); await migrate(db, MIGRATIONS);
  store = new MemStore(); h.store = store; h.cb = null; h.removed = 0; h.native = true;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const mount = () => render(<DbProvider open={async () => ({ db, version: MIGRATIONS.length })}><AutoBackupRunner /></DbProvider>);

describe('AutoBackupRunner lifecycle (Android)', () => {
  it('checks once at launch; many resume events in a row still produce exactly one backup; going to background does nothing', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    mount(); await waitFor(() => expect(store.autos()).toHaveLength(1)); await waitFor(() => expect(h.cb).not.toBeNull());
    await act(async () => { h.cb!({ isActive: false }); for (let i = 0; i < 6; i++) h.cb!({ isActive: true }); await new Promise(r => setTimeout(r, 50)); });
    expect(store.creates).toBe(1); expect(store.autos()).toHaveLength(1);
    expect(interval.mock.calls.some(c => c[1] === 60 * 60 * 1000)).toBe(false);                 // no hourly timer pretending to be a schedule
  });
  it('a resume on a new day creates that day\'s backup (simulated by removing today\'s file), and stops listening on unmount', async () => {
    const view = mount(); await waitFor(() => expect(store.autos()).toHaveLength(1)); await waitFor(() => expect(h.cb).not.toBeNull());
    store.files.clear(); await act(async () => { h.cb!({ isActive: true }); await new Promise(r => setTimeout(r, 50)); });
    await waitFor(() => expect(store.autos()).toHaveLength(1)); expect(store.creates).toBe(2);
    view.unmount(); await waitFor(() => expect(h.removed).toBe(1));
  });
  it('without access it neither creates nor deletes anything', async () => {
    store.folder = 'revoked'; store.files.set('tawze3-backup-2026-11-01.json', 'x');
    mount(); await act(async () => { await new Promise(r => setTimeout(r, 80)); });
    expect(store.creates).toBe(0); expect(store.removed).toEqual([]); expect(store.files.size).toBe(1);
  });
});
