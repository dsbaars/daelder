import '../helpers/storage';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resetEnvForTests } from '../../src/env';
import { getStorage } from '../../src/lib/storage';
import { bookBankTransaction, getBankTransaction, importBankFile, listBankAccounts, listBankTransactions, reverseBankBooking, updateBankAccount } from '../../src/services/bank';
import { closeFiscalYear, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { type Ctx, ServiceError } from '../../src/services/context';
import { requestExport } from '../../src/services/export';
import { addProviderTransaction, createPaymentConnection, disconnectPaymentConnection, fetchProviderTransactions, updatePaymentConnection } from '../../src/services/payment-connections';
import { getSalesInvoice } from '../../src/services/sales-invoices';
import { CSV_FIXTURE } from '../helpers/bank';
import { API_KEY, BTCPAY_URL, type FakeInvoice, STORE, fakeBtcpay, stopFakeBtcpay } from '../helpers/btcpay';
import { appClient, asOwner, createTenant, inAppTransaction } from '../helpers/db';
import { exportAuditfile } from '../helpers/auditfile-round-trip';
import { addPerson } from '../helpers/members';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';
import { readZip } from '../helpers/zip';

// Issue #42: an account at BTCPay Server, from connecting to a booked and reversed payment.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const error = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ServiceError);
  return e as ServiceError;
};
const connect = async (ctx: Ctx, over: Partial<Parameters<typeof createPaymentConnection>[1]> = {}) => (await createPaymentConnection(ctx, { serverUrl: `${BTCPAY_URL}/`, storeId: STORE, apiKey: API_KEY, ...over })).account;
const all = async (ctx: Ctx, bankAccountId: string) => (await listBankTransactions(ctx, { bankAccountId, limit: 100 })).items;
/** 121.00 euros at the rate of the fake server. */
const paid = (id: string, day: string, over: Partial<FakeInvoice> = {}): FakeInvoice => ({ id, created: `${day}T10:00:00Z`, amount: '121.00', payments: [{ at: `${day}T10:05:00Z`, value: '0.00242' }], ...over });
const lines = async (entryId: string) =>
  (await asOwner<{ code: string; amount: string }>('select a.code, l.amount_cents::text as amount from journal_lines l join ledger_accounts a on a.id = l.ledger_account_id where l.entry_id = $1 order by l.line_no', [entryId])).rows.map((r) => [r.code, Number(r.amount)]);

afterEach(() => stopFakeBtcpay());

describe('connecting', () => {
  it('makes an account without an IBAN on its own ledger account, and leaves 1000 for the bank', async () => {
    const T = await createTenant('Koppelen');
    fakeBtcpay();
    const account = await connect(T.ctx);
    expect(account).toMatchObject({ iban: null, provider: 'btcpay', name: 'BTCPay Server', ledgerAccountCode: '1010', connection: { serverUrl: BTCPAY_URL, storeId: STORE, connected: true, lastFetchedAt: null } });
    expect((await importBankFile(T.ctx, { filename: 'ing.csv', bytes: CSV_FIXTURE })).bankAccountCreated).toBe(true);
    expect((await listBankAccounts(T.ctx)).items.map((a) => [a.ledgerAccountCode, a.provider])).toEqual([['1000', null], ['1010', 'btcpay']]);
  });

  it('keeps the key encrypted, and out of answers, the audit log and the export', async () => {
    const T = await createTenant('Sleutel');
    fakeBtcpay();
    const account = await connect(T.ctx);
    const row = (await asOwner<{ secret: string }>('select secret_ciphertext as secret from payment_connections where administration_id = $1', [T.administrationId])).rows[0]!;
    expect(row.secret).toMatch(/^v1\./);
    const audit = JSON.stringify((await asOwner('select * from audit_log where administration_id = $1', [T.administrationId])).rows);
    const made = await requestExport(T.ctx, { kind: 'tables_csv' });
    const key = (await asOwner<{ storage_key: string }>('select storage_key from documents where id = $1', [made.id])).rows[0]!.storage_key;
    const csv = Buffer.from([...readZip(await getStorage().get(key))].find(([name]) => name === 'payment_connections.csv')![1]).toString('utf8');
    expect(csv).toContain(STORE);
    for (const text of [row.secret, audit, csv, JSON.stringify(account)]) expect(text).not.toContain(API_KEY);
    for (const text of [audit, csv, JSON.stringify(account)]) expect(text).not.toContain(row.secret);
  });

  it('warns about a key that may do more than look', async () => {
    const T = await createTenant('Brede sleutel');
    fakeBtcpay({ permissions: [`btcpay.store.canviewinvoices:${STORE}`, 'btcpay.store.canviewpaymentrequests', 'btcpay.store.cancreatepullpayments'] });
    const { warnings } = await createPaymentConnection(T.ctx, { serverUrl: BTCPAY_URL, storeId: STORE, apiKey: API_KEY });
    expect(warnings).toEqual([expect.objectContaining({ code: 'key_too_broad', message: expect.stringContaining('cancreatepullpayments') as string })]);
    expect(warnings[0]!.message).not.toContain('canviewinvoices');
  });

  it.each([
    ['a wrong key', { apiKey: 'b'.repeat(40) }, /kent deze API-sleutel niet/],
    ['another store', { storeId: 'Other' }, /store-ID en de rechten/],
    ['an address without https', { serverUrl: 'http://btcpay.example.test' }, /https/],
    ['a local address', { serverUrl: 'https://192.168.1.2' }, /privé of lokaal/],
  ])('refuses %s and makes nothing', async (_name, over, message) => {
    const T = await createTenant('Geweigerd');
    fakeBtcpay();
    expect((await error(connect(T.ctx, over))).message).toMatch(message);
    expect((await listBankAccounts(T.ctx)).items).toEqual([]);
  });

  it('refuses the same store twice, and an answer that is not from BTCPay Server', async () => {
    const T = await createTenant('Dubbel');
    const server = fakeBtcpay();
    await connect(T.ctx);
    expect((await error(connect(T.ctx))).code).toBe('conflict');
    server.respond = () => ({ status: 200, body: '<html>' });
    expect((await error(connect(T.ctx, { storeId: 'Second' }))).message).toMatch(/geen antwoord van BTCPay Server/);
  });

  it('says what to do when the server has no SECRETS_KEY, before the key goes anywhere', async () => {
    const T = await createTenant('Zonder SECRETS_KEY');
    const server = fakeBtcpay();
    const key = process.env.SECRETS_KEY;
    process.env.SECRETS_KEY = '';
    resetEnvForTests();
    try {
      expect((await error(connect(T.ctx))).message).toMatch(/SECRETS_KEY/);
      expect(server.calls).toEqual([]);
    } finally {
      process.env.SECRETS_KEY = key;
      resetEnvForTests();
    }
  });

  it('replaces the key, and never sends the old one to a new address', async () => {
    const T = await createTenant('Nieuwe sleutel');
    const server = fakeBtcpay();
    const account = await connect(T.ctx);
    server.key = 'c'.repeat(40);
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(/kent deze API-sleutel niet/);
    await expect(updatePaymentConnection(T.ctx, { bankAccountId: account.id, serverUrl: 'https://nieuw.example.test' } as never)).rejects.toMatchObject({ code: 'validation' });
    const r = await updatePaymentConnection(T.ctx, { bankAccountId: account.id, serverUrl: 'https://nieuw.example.test', apiKey: server.key });
    expect(r.account.connection).toMatchObject({ serverUrl: 'https://nieuw.example.test', connected: true });
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 0 });
  });

  it('disconnecting removes the key and keeps the transactions; a new key goes on where it stopped', async () => {
    const T = await createTenant('Ontkoppelen');
    const server = fakeBtcpay({ invoices: [paid('i1', '2026-03-01')] });
    const account = await connect(T.ctx);
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    expect((await disconnectPaymentConnection(T.ctx, { bankAccountId: account.id })).connection!.connected).toBe(false);
    expect((await asOwner('select 1 from payment_connections where administration_id = $1 and secret_ciphertext is not null', [T.administrationId])).rowCount).toBe(0);
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(/ontkoppeld/);
    server.invoices.push(paid('i2', '2026-03-02'));
    await updatePaymentConnection(T.ctx, { bankAccountId: account.id, apiKey: API_KEY });
    // Both invoices are too old to still change; a new start date makes the next fetch look back again.
    await updateBankAccount(T.ctx, { id: account.id, importStartDate: '2026-01-01' });
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    expect((await all(T.ctx, account.id)).map((t) => t.bookingDate)).toEqual(['2026-03-02', '2026-03-01']);
  });
});

describe('fetching', () => {
  it('brings in payments once, as unprocessed transactions, and suggests the invoice of the payment request', async () => {
    const T = await createTenant('Ophalen');
    await completeSeller(T.ctx);
    const customer = await dutchCustomer(T.ctx);
    const first = await finalInvoice(T.ctx, customer.id);
    const second = await finalInvoice(T.ctx, customer.id);
    const server = fakeBtcpay({
      invoices: [paid('i1', '2026-06-20', { metadata: { orderId: 'PAY_REQUEST_r1', paymentRequestId: 'r1' } })],
      requests: [{ id: 'r1', title: `Factuur ${second.number}`, referenceId: second.number, archived: true }],
    });
    const account = await connect(T.ctx);
    const r = await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    expect(r).toMatchObject({ insertedCount: 1, duplicateCount: 0, skippedCount: 0, pendingCount: 0, warnings: [] });
    const [t] = await all(T.ctx, account.id);
    expect(t).toMatchObject({ bookingDate: '2026-06-20', amountCents: 12100, status: 'unprocessed', journalEntryId: null });
    expect(t!.description).toContain(`Factuur ${second.number}`);
    expect(t!.description).not.toContain('PAY_REQUEST');
    // Both invoices have this amount; the number decides.
    const view = await getBankTransaction(T.ctx, t!.id);
    expect(view.suggestions[0]).toMatchObject({ items: [{ id: second.id }], reasons: expect.arrayContaining(['number', 'amount']) as string[] });

    const booked = await bookBankTransaction(T.ctx, { id: t!.id, booking: { type: 'match', items: [{ kind: 'sales_invoice', id: second.id }] } });
    expect(await lines(booked.booking!.entryId)).toEqual([['1010', 12100], ['1100', -12100]]);
    expect((await getSalesInvoice(T.ctx, second.id)).openCents).toBe(0);
    expect((await getSalesInvoice(T.ctx, first.id)).openCents).toBe(12100);

    server.invoices.push(paid('i2', '2026-06-21'));
    await updateBankAccount(T.ctx, { id: account.id, importStartDate: '2026-06-01' });
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 1, duplicateCount: 1 });
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 0, importId: null });

    await reverseBankBooking(T.ctx, { id: t!.id });
    expect((await getSalesInvoice(T.ctx, second.id)).openCents).toBe(12100);
  });

  it('asks again from the oldest invoice that can still change', async () => {
    const T = await createTenant('Vanaf');
    const now = Date.now();
    const ago = (hours: number) => new Date(now - hours * 3600_000).toISOString();
    const open: FakeInvoice = { id: 'open', created: ago(48), amount: '121.00', status: 'New', monitoringUntil: ago(-24) };
    const server = fakeBtcpay({ invoices: [paid('old', '2026-03-01'), open] });
    const account = await connect(T.ctx);
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    open.status = 'Settled';
    open.payments = [{ at: ago(1), value: '0.00242' }];
    server.calls.length = 0;
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 1, duplicateCount: 0 });
    expect(server.calls[0]).toContain(`startDate=${Math.floor(Date.parse(open.created) / 1000)}`);
  });

  it('waits for a payment that is not final, and says so', async () => {
    const T = await createTenant('Onderweg');
    fakeBtcpay({ invoices: [paid('i1', '2026-03-01', { status: 'Processing', payments: [{ at: '2026-03-01T10:05:00Z', value: '0.00242', status: 'Processing' }] })] });
    const account = await connect(T.ctx);
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 0, pendingCount: 1 });
  });

  it('reads more than one page, also archived invoices, and leaves out what is before the start date', async () => {
    const T = await createTenant('Bladzijden');
    const invoices = Array.from({ length: 230 }, (_, i) => paid(`i${i}`, `2026-02-${String((i % 28) + 1).padStart(2, '0')}`, { archived: i % 2 === 0 }));
    fakeBtcpay({ invoices: [...invoices, paid('early', '2026-01-31'), paid('crossing', '2026-01-31', { payments: [{ at: '2026-02-01T10:00:00Z', value: '0.00242' }] })] });
    const account = await connect(T.ctx, { importStartDate: '2026-02-01' });
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 231, skippedCount: 1 });
  });

  it('names what cannot come in: another currency, and paid by hand', async () => {
    const T = await createTenant('Meldingen');
    fakeBtcpay({ invoices: [paid('usd', '2026-03-01', { currency: 'USD' }), paid('marked', '2026-03-01', { additionalStatus: 'Marked', payments: [] })] });
    const account = await connect(T.ctx);
    const r = await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    expect(r.insertedCount).toBe(0);
    expect(r.warnings.map((w) => [w.code, /usd|marked/.exec(w.message)?.[0]])).toEqual([['other_currency', 'usd'], ['marked_as_paid', 'marked']]);
    // Named once, so it is kept.
    const kept = await asOwner<{ warnings: unknown }>('select warnings from bank_imports where administration_id = $1', [T.administrationId]);
    expect(kept.rows).toEqual([{ warnings: r.warnings }]);
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ importId: null, warnings: [] });
  });

  it.each([
    ['an unknown status', () => ({ status: 200, body: JSON.stringify([{ id: 'x' }]) }), /antwoord dat Daelder niet begrijpt/],
    ['a server error', () => ({ status: 500, body: '' }), /fout \(500\)/],
  ])('imports nothing at %s', async (_name, respond, message) => {
    const T = await createTenant('Kapot');
    const server = fakeBtcpay({ invoices: [paid('i1', '2026-03-01')] });
    const account = await connect(T.ctx);
    server.respond = respond;
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(message);
    expect(await all(T.ctx, account.id)).toEqual([]);
  });

  const raw = (over: object, payment: object = {}) => [{
    id: 'inv', status: 'Settled', additionalStatus: 'None', amount: '121.00', currency: 'EUR', createdTime: 1_772_000_000, monitoringExpiration: 1_772_000_900, metadata: {},
    paymentMethods: [{ paymentMethodId: 'BTC-LN', currency: 'BTC', rate: '50000', payments: [{ id: 'p', receivedDate: 1_772_000_060, value: '0.00242', status: 'Settled', ...payment }] }], ...over,
  }];
  it.each([
    ['a payment in the year 2100', raw({}, { receivedDate: 4_102_444_800 })],
    ['a moment that is no date', raw({}, { receivedDate: 9e15 })],
    ['an amount too large to be money', raw({}, { value: '99999999999999999999' })],
    ['a half emoji in an id', raw({ id: 'inv\ud83d' })],
    ['an id without end', raw({ id: 'i'.repeat(5000) })],
    ['an invoice with 200,000 payments', raw({ paymentMethods: [{ paymentMethodId: 'BTC-LN', currency: 'BTC', rate: '1', payments: Array.from({ length: 200_000 }, (_, i) => ({ id: `p${i}`, receivedDate: 1, value: '1', status: 'Settled' })) }] })],
    ['more invoices than asked for', Array.from({ length: 101 }, (_, i) => raw({ id: `i${i}` })[0])],
    ['the same page again and again', Array.from({ length: 100 }, (_, i) => raw({ id: `i${i}` })[0])],
  ])('refuses %s and says that the answer is not understood', async (_name, body) => {
    const T = await createTenant('Vreemd antwoord');
    const server = fakeBtcpay();
    const account = await connect(T.ctx);
    server.calls.length = 0;
    server.respond = () => ({ status: 200, body: JSON.stringify(body) });
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(/antwoord dat Daelder niet begrijpt/);
    expect(server.calls.length).toBeLessThanOrEqual(2);
    expect(await all(T.ctx, account.id)).toEqual([]);
  });

  it('takes the strangest texts, as one line that the database can keep', async () => {
    const T = await createTenant('Vreemde tekst');
    const server = fakeBtcpay();
    const account = await connect(T.ctx);
    server.respond = () => ({ status: 200, body: JSON.stringify(raw({ metadata: { orderId: { a: [] }, itemDesc: `A\u0000B\n\ud83dC ${'x'.repeat(300)}`, buyerName: `${'y'.repeat(199)}😀`, other: 'z' } })) });
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    const [t] = await all(T.ctx, account.id);
    expect(t!.description).toMatch(/^A B C x+ BTCPay Server, /);
    expect(t!.counterpartyName).toBe('y'.repeat(199));
  });

  it('stops when a server sends too much in total, and gives each request what is left', async () => {
    const T = await createTenant('Te veel');
    const server = fakeBtcpay();
    const account = await connect(T.ctx);
    let n = 0;
    server.limits.length = 0;
    server.respond = () => ({ status: 200, body: `${JSON.stringify(Array.from({ length: 100 }, () => raw({ id: `i${n++}` })[0]))}${' '.repeat(9 * 1024 * 1024)}` });
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(/te veel in BTCPay Server/);
    expect(server.limits.length).toBeLessThan(13);
    expect(server.limits.at(-1)!.maxBytes).toBeLessThan(server.limits[0]!.maxBytes!);
  });

  it('asks a provider one thing at a time per user, also when connecting', async () => {
    const T = await createTenant('Beurten');
    const server = fakeBtcpay();
    await Promise.allSettled(Array.from({ length: 5 }, (_, i) => connect(T.ctx, { storeId: `Other${i}` })));
    expect(server.most).toBe(1);
  });

  it('two fetches at the same time add a payment once', async () => {
    const T = await createTenant('Tegelijk');
    fakeBtcpay({ invoices: [paid('i1', '2026-03-01'), paid('i2', '2026-03-02')] });
    const account = await connect(T.ctx);
    // Two people: one user already waits for their own turn.
    const other = (await addPerson(T.administrationId, 'preparer')).ctx;
    const r = await Promise.all([fetchProviderTransactions(T.ctx, { bankAccountId: account.id }), fetchProviderTransactions(other, { bankAccountId: account.id })]);
    expect(r.map((x) => x.insertedCount).sort()).toEqual([0, 2]);
    expect(await all(T.ctx, account.id)).toHaveLength(2);
  });

  it('refuses payments in a closed year that are not there yet, and starts a new account after it', async () => {
    const T = await createTenant('Afgesloten');
    const server = fakeBtcpay();
    const account = await connect(T.ctx, { importStartDate: '2024-01-01' });
    // Not fetched since the period ended: a payment may be missing.
    expect(await getVatQuarter(T.ctx, { year: 2024, quarter: 1 })).toMatchObject({ canClose: false, blockers: { unfetchedProviderAccounts: 1 } });
    expect((await error(closeVatQuarter(T.ctx, { year: 2024, quarter: 1 }))).message).toMatch(/betaalprovider zijn na het kwartaal nog niet opgehaald/);
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(T.ctx, { year: 2024, quarter });
    await asOwner(`update payment_connections set last_fetched_at = '2024-12-31T22:59:00Z' where administration_id = $1`, [T.administrationId]);
    expect((await error(closeFiscalYear(T.ctx, { year: 2024 }))).message).toMatch(/betaalprovider zijn na het jaar nog niet opgehaald/);
    // An hour later it is the new year in the Netherlands.
    await asOwner(`update payment_connections set last_fetched_at = '2024-12-31T23:01:00Z' where administration_id = $1`, [T.administrationId]);
    await closeFiscalYear(T.ctx, { year: 2024 });
    server.invoices.push(paid('i1', '2024-05-01'));
    await updateBankAccount(T.ctx, { id: account.id, importStartDate: '2024-01-01' });
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(/01-05-2024.*31-12-2024.*01-01-2025/s);
    expect((await error(addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2024-06-01', amountCents: -100, description: 'x' }))).message).toMatch(/afgesloten/);
    await updateBankAccount(T.ctx, { id: account.id, importStartDate: '2025-01-01' });
    // Asked for from 90 days before the new start date, so this payment is not even in the answer.
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 0, skippedCount: 0 });
  });

  it('looks 90 days before the start date for an invoice that was paid after it', async () => {
    const T = await createTenant('Negentig dagen');
    const late = { payments: [{ at: '2026-06-02T10:00:00Z', value: '0.00242' }] };
    fakeBtcpay({ invoices: [paid('in', '2026-03-03', late), paid('out', '2026-03-02', late)] });
    const account = await connect(T.ctx, { importStartDate: '2026-06-01' });
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    expect((await all(T.ctx, account.id)).map((t) => t.bookingDate)).toEqual(['2026-06-02']);
  });

  it('says when a payment falls in a closed VAT quarter', async () => {
    const T = await createTenant('Btw gesloten');
    const server = fakeBtcpay();
    const account = await connect(T.ctx, { importStartDate: '2026-01-01' });
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    await closeVatQuarter(T.ctx, { year: 2026, quarter: 1 });
    server.invoices.push(paid('i1', '2026-03-01'));
    await updateBankAccount(T.ctx, { id: account.id, importStartDate: '2026-01-01' });
    expect(await fetchProviderTransactions(T.ctx, { bankAccountId: account.id })).toMatchObject({ insertedCount: 1, warnings: [{ code: 'vat_period_closed' }] });
  });

  it('refuses an archived account, and an account that changed while fetching', async () => {
    const T = await createTenant('Gewijzigd');
    const server = fakeBtcpay({ invoices: [paid('i1', '2026-03-01')] });
    const account = await connect(T.ctx);
    server.during = async () => {
      server.during = null;
      await updateBankAccount(T.ctx, { id: account.id, importStartDate: '2026-04-01' });
    };
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).code).toBe('conflict');
    expect(await all(T.ctx, account.id)).toEqual([]);
    await updateBankAccount(T.ctx, { id: account.id, archived: true });
    expect((await error(fetchProviderTransactions(T.ctx, { bankAccountId: account.id }))).message).toMatch(/gearchiveerd/);
    expect((await error(addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-05-01', amountCents: 1, description: 'x' }))).message).toMatch(/gearchiveerd/);
  });

  it('writes who did what, and from where, in the audit log', async () => {
    const T = await createTenant('Audit');
    fakeBtcpay();
    const account = await connect(T.ctx);
    await fetchProviderTransactions({ ...T.ctx, source: 'mcp' }, { bankAccountId: account.id });
    await addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-03-01', amountCents: 1, description: 'x' });
    await disconnectPaymentConnection(T.ctx, { bankAccountId: account.id });
    expect((await asOwner<{ action: string; source: string }>('select action, source from audit_log where administration_id = $1 order by id', [T.administrationId])).rows.map((r) => [r.action, r.source])).toEqual([
      ['payment_connection.create', 'ui'], ['payment_connection.fetch', 'mcp'], ['bank_transaction.add', 'ui'], ['payment_connection.disconnect', 'ui'],
    ]);
  });

  it('goes into a valid auditfile, without an account number', async () => {
    const T = await createTenant('Auditfile');
    await completeSeller(T.ctx);
    fakeBtcpay({ invoices: [paid('i1', '2025-03-01')] });
    const account = await connect(T.ctx);
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    await bookBankTransaction(T.ctx, { id: (await all(T.ctx, account.id))[0]!.id, booking: { type: 'transfer' } });
    // exportAuditfile checks the XSD and the consistency rules.
    const { xml } = await exportAuditfile(T.ctx, 2025);
    expect(xml).toContain('BANK-1010');
    expect(xml).not.toContain('<bankAccNr></bankAccNr>');
  });

  it('a bank file does not go into this account', async () => {
    const T = await createTenant('Bankbestand');
    fakeBtcpay();
    const account = await connect(T.ctx);
    expect((await error(importBankFile(T.ctx, { filename: 'ing.csv', bytes: CSV_FIXTURE, bankAccountId: account.id }))).message).toMatch(/betaalprovider/);
  });
});

describe('a transaction by hand', () => {
  it('takes sold bitcoin off the account through 1090, and the opposite amount puts a mistake right', async () => {
    const T = await createTenant('Met de hand');
    fakeBtcpay({ invoices: [paid('i1', '2026-03-01')] });
    const account = await connect(T.ctx);
    await fetchProviderTransactions(T.ctx, { bankAccountId: account.id });
    const out = await addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-03-05', amountCents: -12100, description: 'Bitcoin verkocht', idempotencyKey: 'k1' });
    expect(out).toMatchObject({ amountCents: -12100, status: 'unprocessed', booking: null });
    expect((await addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-03-05', amountCents: -12100, description: 'Bitcoin verkocht', idempotencyKey: 'k1' })).id).toBe(out.id);
    const booked = await bookBankTransaction(T.ctx, { id: out.id, booking: { type: 'transfer' } });
    expect(await lines(booked.booking!.entryId)).toEqual([['1010', -12100], ['1090', 12100]]);
    // The same twice is allowed: two sales on one day.
    await addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-03-05', amountCents: -12100, description: 'Bitcoin verkocht' });
    await addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-03-05', amountCents: 12100, description: 'Correctie' });
    expect((await all(T.ctx, account.id)).reduce((sum, t) => sum + t.amountCents, 0)).toBe(0);
  });

  it('refuses a bank account, 0, the future and a day before the start', async () => {
    const T = await createTenant('Geweigerd met de hand');
    fakeBtcpay();
    const account = await connect(T.ctx, { importStartDate: '2026-02-01' });
    const bank = await importBankFile(T.ctx, { filename: 'ing.csv', bytes: CSV_FIXTURE });
    const add = (over: object) => error(addProviderTransaction(T.ctx, { bankAccountId: account.id, date: '2026-03-01', amountCents: -100, description: 'x', ...over }));
    expect((await add({ bankAccountId: bank.bankAccountId })).code).toBe('not_found');
    expect((await add({ amountCents: 0 })).code).toBe('validation');
    expect((await add({ date: '2099-01-01' })).message).toMatch(/toekomst/);
    expect((await add({ date: '2026-01-31' })).message).toMatch(/begint op 01-02-2026/);
  });
});

describe('two administrations', () => {
  let A: Tenant;
  let B: Tenant;
  let ofB: string;
  beforeAll(async () => {
    A = await createTenant('Provider A');
    B = await createTenant('Provider B');
    fakeBtcpay({ invoices: [paid('i1', '2026-03-01')] });
    ofB = (await connect(B.ctx)).id;
    await fetchProviderTransactions(B.ctx, { bankAccountId: ofB });
  });
  afterAll(() => stopFakeBtcpay());

  it('A cannot see, fetch, change, disconnect or add to the account of B', async () => {
    const server = fakeBtcpay();
    expect((await listBankAccounts(A.ctx, { includeArchived: true })).items).toEqual([]);
    for (const attempt of [
      () => fetchProviderTransactions(A.ctx, { bankAccountId: ofB }),
      () => updatePaymentConnection(A.ctx, { bankAccountId: ofB, apiKey: API_KEY }),
      () => disconnectPaymentConnection(A.ctx, { bankAccountId: ofB }),
      () => addProviderTransaction(A.ctx, { bankAccountId: ofB, date: '2026-03-01', amountCents: -100, description: 'x' }),
    ]) expect((await error(attempt())).code).toBe('not_found');
    expect(server.calls).toEqual([]);
    expect((await listBankAccounts(B.ctx)).items[0]).toMatchObject({ transactionCount: 1, connection: { connected: true } });
  });

  it('both can connect the same store, each with its own transactions', async () => {
    fakeBtcpay({ invoices: [paid('i1', '2026-03-01')] });
    const own = await connect(A.ctx);
    expect(await fetchProviderTransactions(A.ctx, { bankAccountId: own.id })).toMatchObject({ insertedCount: 1 });
  });

  it('raw SQL as the app role: no rows without context, none of B, no reference into B, and no other store', async () => {
    const c = await appClient();
    try {
      expect((await c.query('select 1 from payment_connections')).rowCount).toBe(0);
    } finally {
      await c.end();
    }
    const as = { userId: A.userId, administrationId: A.administrationId };
    expect(await inAppTransaction(as, async (q) => {
      expect((await q.query('select 1 from payment_connections where administration_id = $1', [B.administrationId])).rowCount).toBe(0);
      expect((await q.query('update payment_connections set secret_ciphertext = null where administration_id = $1', [B.administrationId])).rowCount).toBe(0);
    })).toBeUndefined();
    expect(await inAppTransaction(as, async (q) => void (await q.query(`insert into payment_connections (administration_id, bank_account_id, external_account, server_url) values ($1, $2, 'x', 'https://x.test')`, [A.administrationId, ofB])))).toBeInstanceOf(Error);
    expect(await inAppTransaction(as, async (q) => void (await q.query(`insert into payment_connections (administration_id, bank_account_id, external_account, server_url) values ($1, $2, 'x', 'https://x.test')`, [B.administrationId, ofB])))).toBeInstanceOf(Error);
    expect((await inAppTransaction(as, async (q) => void (await q.query(`update payment_connections set external_account = 'x'`))))?.message).toMatch(/cannot change/);
    expect((await inAppTransaction(as, async (q) => void (await q.query(`update bank_accounts set provider = null, iban = 'NL20TEST0000000001'`))))?.message).toMatch(/cannot change/);
    expect((await inAppTransaction(as, async (q) => void (await q.query('delete from payment_connections'))))?.message).toMatch(/permission denied/);
  });
});
