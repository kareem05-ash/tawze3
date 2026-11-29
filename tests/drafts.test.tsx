// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, cleanup, within, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SqlJsDb } from '../src/db/sqljsAdapter';
import { migrate } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import * as S from '../src/services';
import { DbProvider } from '../src/ui/DbProvider';
import { ThemeProvider } from '../src/ui/theme';
import { Shell } from '../src/ui/Shell';
import { drafts, useDraft } from '../src/ui/drafts';
import { ar } from '../src/i18n/ar';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
const wasm = readFileSync('node_modules/sql.js/dist/sql-wasm.wasm');
let db: SqlJsDb; let ids: { piece: number; prod: number; cust: number; cust2: number; supp: number };
const mount = () => render(<ThemeProvider><DbProvider open={async () => ({ db, version: MIGRATIONS.length })}><Shell /></DbProvider></ThemeProvider>);
async function boot(hash: string) { location.hash = hash; const r = mount(); await screen.findByRole('banner'); return r; }
const nav = async (hash: string) => { await act(async () => { location.hash = hash; await new Promise(r => setTimeout(r, 30)); }); };
const selects = (c: HTMLElement) => [...c.querySelectorAll('select')] as HTMLSelectElement[];

beforeEach(async () => {
  drafts.clearAll();
  db = await SqlJsDb.open(undefined, { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer });
  await migrate(db, MIGRATIONS);
  const piece = await S.createUnit(db, 'قطعة');
  const prod = await S.createProduct(db, { name: 'شيبسي كبير', baseUnitId: piece, buyPrice: 500, sellPrice: 700, lowStockMilli: 0 });
  const cust = await S.createParty(db, { kind: 'customer', name: 'سوبر ماركت النور' }); const cust2 = await S.createParty(db, { kind: 'customer', name: 'بقالة السلام' });
  const supp = await S.createParty(db, { kind: 'supplier', name: 'شركة الأمل' });
  await S.postInvoice(db, { kind: 'purchase', partyId: supp, date: '2026-11-01', lines: [{ productId: prod, unitId: piece, qtyMilli: 100000, unitPrice: 500 }] });
  ids = { piece, prod, cust, cust2, supp };
});
afterEach(() => { cleanup(); location.hash = ''; });

/** Fills the new-sale form: customer, product, quantity, price, notes. */
async function fillSale(c: HTMLElement, o: { qty: string; price: string; notes: string }) {
  await waitFor(() => expect(selects(c)[0]!.options.length).toBeGreaterThan(1));
  await userEvent.selectOptions(selects(c)[0]!, String(ids.cust));
  await waitFor(() => expect(selects(c)[1]!.options.length).toBeGreaterThan(1));
  await userEvent.selectOptions(selects(c)[1]!, String(ids.prod));
  const qty = screen.getByLabelText(ar.common.qty); await userEvent.clear(qty); await userEvent.type(qty, o.qty);
  const price = screen.getByLabelText(ar.common.price); await userEvent.clear(price); await userEvent.type(price, o.price);
  await userEvent.type(screen.getByLabelText(ar.common.notes), o.notes);
}

describe('useDraft', () => {
  it('stores edits synchronously, restores them for a new mount, seeds without storing, and resets', () => {
    const a = renderHook(() => useDraft('k', () => ({ x: '', y: 0 })));
    act(() => a.result.current.update({ x: 'hello' }));
    expect(drafts.get('k')).toEqual({ x: 'hello', y: 0 });
    a.unmount();
    const b = renderHook(() => useDraft('k', () => ({ x: '', y: 0 })));
    expect(b.result.current.value.x).toBe('hello'); expect(b.result.current.restored).toBe(true);
    act(() => b.result.current.reset()); expect(drafts.has('k')).toBe(false); expect(b.result.current.value.x).toBe('');
    act(() => b.result.current.seed({ y: 5 })); expect(drafts.has('k')).toBe(false); expect(b.result.current.value.y).toBe(5);
    act(() => b.result.current.update(cur => ({ y: cur.y + 1 }))); expect(drafts.get('k')).toEqual({ x: '', y: 6 });
  });
  it('different keys never share data', () => {
    const a = renderHook(() => useDraft('a', () => ({ v: '' }))); const b = renderHook(() => useDraft('b', () => ({ v: '' })));
    act(() => a.result.current.update({ v: '1' })); expect(b.result.current.value.v).toBe(''); expect(drafts.has('b')).toBe(false);
  });
});

describe('invoice draft survives navigation', () => {
  it('keeps customer, product, quantity, price, notes and an added line after leaving and coming back', async () => {
    const { container } = await boot('#sales/new');
    await fillSale(container, { qty: '3', price: '8', notes: 'ملاحظة مؤقتة' });
    await userEvent.click(screen.getByText(`＋ ${ar.invoice.addLine}`));
    await nav('#more'); await screen.findByText(ar.more.products);
    await nav('#sales/new');
    await waitFor(() => expect(selects(container)[0]!.value).toBe(String(ids.cust)));
    expect(selects(container)[1]!.value).toBe(String(ids.prod));
    expect((screen.getAllByLabelText(ar.common.qty)[0] as HTMLInputElement).value).toBe('3');
    expect((screen.getAllByLabelText(ar.common.price)[0] as HTMLInputElement).value).toBe('8');
    expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('ملاحظة مؤقتة');
    expect(container.querySelectorAll('section.line')).toHaveLength(2);
  });
  it('survives switching bottom-nav tabs', async () => {
    const { container } = await boot('#sales/new');
    await fillSale(container, { qty: '2', price: '9', notes: 'x' });
    const bottom = screen.getByRole('navigation');
    for (const t of [ar.nav.parties, ar.nav.purchases, ar.nav.home, ar.nav.more]) { await userEvent.click(within(bottom).getByText(t)); await new Promise(r => setTimeout(r, 20)); }
    await nav('#sales/new');
    await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('x'));
    expect((screen.getAllByLabelText(ar.common.qty)[0] as HTMLInputElement).value).toBe('2');
  });
  it('survives the whole screen being unmounted and mounted again', async () => {
    const first = await boot('#sales/new'); await fillSale(first.container, { qty: '4', price: '7', notes: 'قبل الإغلاق' });
    cleanup();
    const second = await boot('#sales/new');
    await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('قبل الإغلاق'));
    expect(selects(second.container)[0]!.value).toBe(String(ids.cust));
  });
  it('typing and leaving immediately keeps the last keystroke (stored synchronously, not in a later effect)', async () => {
    await boot('#sales/new');
    const notes = screen.getByLabelText(ar.common.notes); await userEvent.type(notes, 'abc'); await nav('#home'); 
    expect((drafts.get<{ notes: string }>('invoice:sale:new:'))?.notes).toBe('abc');
  });
});

describe('draft lifecycle', () => {
  it('a successful save clears ONLY that draft; the purchase draft stays; the sale form is empty again', async () => {
    const sale = await boot('#sales/new'); await fillSale(sale.container, { qty: '3', price: '8', notes: 'للحفظ' });
    await nav('#purchases/new'); await waitFor(() => expect(selects(sale.container)[0]!.options.length).toBeGreaterThan(1));
    await userEvent.type(screen.getByLabelText(ar.common.notes), 'مسودة شراء');
    expect(drafts.keys().sort()).toEqual(['invoice:purchase:new:', 'invoice:sale:new:']);
    await nav('#sales/new'); await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('للحفظ'));
    await userEvent.click(screen.getByText(ar.common.save, { selector: 'button.btn.block' }));
    await waitFor(async () => expect((await S.listInvoices(db, { kind: 'sale' })).length).toBe(1));
    expect(drafts.keys()).toEqual(['invoice:purchase:new:']);
    await nav('#sales/new'); await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe(''));
    await nav('#purchases/new'); await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('مسودة شراء'));
  });
  it('explicit discard (with confirmation) clears the intended draft only', async () => {
    const sale = await boot('#sales/new'); await fillSale(sale.container, { qty: '3', price: '8', notes: 'سيُمسح' });
    drafts.set('invoice:purchase:new:', { keep: true });
    await userEvent.click(screen.getByText(ar.invoice.discardDraft));
    const dlg = await screen.findByRole('dialog'); await userEvent.click(within(dlg).getByText(ar.invoice.discardYes));
    await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe(''));
    expect(drafts.has('invoice:sale:new:')).toBe(false); expect(drafts.has('invoice:purchase:new:')).toBe(true);
    expect(selects(sale.container)[0]!.value).toBe('');
  });
  it('the discard button only appears once there is something to discard', async () => {
    await boot('#sales/new'); expect(screen.queryByText(ar.invoice.discardDraft)).toBeNull();
    await userEvent.type(screen.getByLabelText(ar.common.notes), 'a'); expect(screen.getByText(ar.invoice.discardDraft)).toBeTruthy();
  });
  it('drafts of different forms and records are isolated', async () => {
    const sale = await boot('#sales/new'); await userEvent.type(screen.getByLabelText(ar.common.notes), 'عام');
    await nav(`#sales/new/${ids.cust2}`); await waitFor(() => expect(selects(sale.container)[0]!.value).toBe(String(ids.cust2)));
    expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('');              // a different draft: opened for a specific account
    await userEvent.type(screen.getByLabelText(ar.common.notes), 'خاص');
    await nav('#sales/new'); await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe('عام'));
    await nav('#purchases/new'); await waitFor(() => expect((screen.getByLabelText(ar.common.notes) as HTMLInputElement).value).toBe(''));
  });
  it('a restored draft that points at an account archived meanwhile does not keep an invisible stale account', async () => {
    drafts.set('invoice:sale:new:', { party: String(ids.cust2), date: null, lines: [{ key: 900, productId: '', unitId: '', qty: '1', price: '', discount: '' }], disc: '', paid: '', ext: '', notes: 'x' });
    await S.archiveParty(db, ids.cust2, true);
    const { container } = await boot('#sales/new');
    await waitFor(() => expect(selects(container)[0]!.value).toBe(''));
    expect(drafts.get<{ party: string }>('invoice:sale:new:')?.party).toBe('');
  });
  it('an untouched date follows today instead of freezing the day the draft was started', async () => {
    drafts.set('invoice:sale:new:', { party: '', date: null, lines: [{ key: 901, productId: '', unitId: '', qty: '1', price: '', discount: '' }], disc: '', paid: '', ext: '', notes: 'x' });
    await boot('#sales/new'); expect((document.querySelector('input[type="date"]') as HTMLInputElement).value).toBe(new Date().toLocaleDateString('en-CA'));
  });
});

describe('drafts are not business records', () => {
  it('an unfinished invoice creates no invoice, no ledger entry, no balance change, and is not part of a backup', async () => {
    const before = { inv: (await S.listInvoices(db, {})).length, bal: await S.getPartyBalance(db, ids.cust) };
    const sale = await boot('#sales/new'); await fillSale(sale.container, { qty: '3', price: '8', notes: 'SECRET-DRAFT-TEXT' });
    await nav('#home'); await nav('#sales');
    expect((await S.listInvoices(db, {})).length).toBe(before.inv); expect(await S.getPartyBalance(db, ids.cust)).toBe(before.bal);
    expect((await S.createBackup(db)).text).not.toContain('SECRET-DRAFT-TEXT');
    expect((await db.all<{ n: number }>('SELECT COUNT(*) AS n FROM invoices WHERE notes LIKE ?', ['%SECRET-DRAFT-TEXT%']))[0]!.n).toBe(0);
  });
});

describe('other forms keep their drafts', () => {
  it('new account form: reopened after navigating away it has the typed values; Cancel discards', async () => {
    await boot('#parties');
    await userEvent.click(await screen.findByRole('button', { name: ar.party.addCustomer }));
    await userEvent.type(await screen.findByLabelText(ar.common.name), 'عميل جديد'); await userEvent.type(screen.getByLabelText(ar.common.phone), '0100');
    await nav('#more'); await screen.findByText(ar.more.products); await nav('#parties');
    expect(screen.queryByRole('dialog')).toBeNull();                                                  // the sheet itself is closed after leaving
    await userEvent.click(await screen.findByRole('button', { name: ar.party.addCustomer }));
    expect((await screen.findByLabelText(ar.common.name) as HTMLInputElement).value).toBe('عميل جديد'); expect((screen.getByLabelText(ar.common.phone) as HTMLInputElement).value).toBe('0100');
    await userEvent.click(within(screen.getByRole('dialog')).getByText(ar.common.cancel));
    await waitFor(() => expect(drafts.keys().filter(k => k.startsWith('party:'))).toEqual([]));
  });
  it('customer and supplier forms, and the copy opened from an invoice, do not share a draft', async () => {
    await boot('#parties');
    await userEvent.click(await screen.findByRole('button', { name: ar.party.addCustomer })); await userEvent.type(await screen.findByLabelText(ar.common.name), 'C');
    await userEvent.click(within(screen.getByRole('dialog')).getByText(ar.common.cancel)); // cancel -> customer draft gone
    await userEvent.click(within(screen.getByRole('banner').parentElement!).getByText(ar.party.suppliers)); 
    await userEvent.click(await screen.findByRole('button', { name: ar.party.addSupplier })); await userEvent.type(await screen.findByLabelText(ar.common.name), 'S');
    expect(drafts.keys()).toEqual(['party:new:supplier']);
    drafts.set('party:new:customer:invoice', { name: 'inline' }); expect(drafts.get<{ name: string }>('party:new:supplier')!.name).toBe('S');
  });
  it('payment amount typed on an account survives navigation and is cleared after saving', async () => {
    await S.postInvoice(db, { kind: 'sale', partyId: ids.cust, date: '2026-11-02', lines: [{ productId: ids.prod, unitId: ids.piece, qtyMilli: 2000, unitPrice: 700 }] });
    await boot(`#parties/${ids.cust}`);
    await userEvent.click(await screen.findByRole('button', { name: ar.payment.receive }));
    const amount = await screen.findByLabelText(ar.common.amount); await userEvent.clear(amount); await userEvent.type(amount, '5');
    await nav('#more'); await screen.findByText(ar.more.products); await nav(`#parties/${ids.cust}`);
    await userEvent.click(await screen.findByRole('button', { name: ar.payment.receive }));
    expect((await screen.findByLabelText(ar.common.amount) as HTMLInputElement).value).toBe('5');
    await userEvent.click(screen.getByRole('button', { name: ar.payment.receiveBtn }));
    await waitFor(() => expect(drafts.keys().filter(k => k.startsWith('payment:'))).toEqual([]));
  });
  it('product form keeps typed values across navigation', async () => {
    await boot('#more/products/new');
    await userEvent.type(await screen.findByLabelText(ar.product.name), 'صنف قيد الإدخال'); await userEvent.type(screen.getByLabelText(ar.product.sellPrice), '12');
    await nav('#home'); await nav('#more/products/new');
    expect((await screen.findByLabelText(ar.product.name) as HTMLInputElement).value).toBe('صنف قيد الإدخال'); expect((screen.getByLabelText(ar.product.sellPrice) as HTMLInputElement).value).toBe('12');
    expect((await S.listProducts(db)).map(p => p.name)).not.toContain('صنف قيد الإدخال');
  });
});
