import '../helpers/storage';
import { randomBytes, randomUUID } from 'node:crypto';
import { extractText } from 'unpdf';
import { beforeAll, describe, expect, it } from 'vitest';
import { ownerDb } from '../../src/db/admin';
import { createAdministration } from '../../src/db/seed';
import { createZip } from '../../src/lib/zip';
import { completeOnboarding, updateAdministration } from '../../src/services/administration';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { createContact } from '../../src/services/contacts';
import { type Ctx, ServiceError } from '../../src/services/context';
import { uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { MAX_UBL_FILES, type OpeningBalanceInput, confirmOpeningBalance, getOpeningBalanceSetup, previewOpeningBalance, uploadOpeningInvoices } from '../../src/services/opening-balance';
import { reopenPeriod } from '../../src/services/reopen';
import { getBalanceSheet, getTrialBalance, getVatReport, listOpenItems, todayInNetherlands } from '../../src/services/reports';
import { createResultAppropriationDraft } from '../../src/services/result-appropriation';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice, getSalesInvoicePdf, listSalesInvoices, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { requestExport } from '../../src/services/export';
import { readDocument } from '../../src/services/documents';
import { exportAuditfile, expectSameBooks } from '../helpers/auditfile-round-trip';
import { accountId, asOwner, createTenant, ownerUrl, vatCodeId } from '../helpers/db';
import { createFoundation } from '../helpers/foundation';
import { XAF_40, importAuditfile } from '../helpers/ledger-import';
import { balancesOf, openPurchase, openSale, startWith, uploadUbl } from '../helpers/opening-balance';
import { createPartnership } from '../helpers/partnership';
import { createPrivateLimited } from '../helpers/private-limited';
import { dutchCustomer, finalInvoice } from '../helpers/sales';
import { OWN, type UblSpec, ubl, ublBytes } from '../helpers/ubl';
import { parseCsv, readZip } from '../helpers/zip';

// Issue #36: what is refused and why, the start of every legal form, and closing, reopening and exporting after it.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const SUPPLIER = { name: 'Drukkerij Letter', kvk: '55555555', vatId: 'NL555555555B01' };
const SALE: UblSpec = { number: 'V-1', date: '2024-12-02', dueDate: '2025-01-01' };
const PURCHASE: UblSpec = { number: 'I-1', date: '2024-12-02', dueDate: '2025-01-01', seller: SUPPLIER, buyer: OWN };

async function company(name: string): Promise<Tenant> {
  const t = await createTenant(name);
  await updateAdministration(t.ctx, { kvkNumber: OWN.kvk, vatId: OWN.vatId });
  return t;
}
async function refusal(p: Promise<unknown>): Promise<string> {
  const e: unknown = await p.catch((x: unknown) => x);
  if (!(e instanceof ServiceError)) throw new Error(`not refused: ${String(e)}`);
  return [e.message, ...(Array.isArray(e.details) ? (e.details as { message: string }[]) : []).map((d) => d.message)].join(' ');
}
const balances = async (ctx: Ctx, date: string) => (await getBalanceSheet(ctx, { date })).balances;
const problemsOf = async (ctx: Ctx, input: OpeningBalanceInput) => (await previewOpeningBalance(ctx, input)).problems;

describe('uploading files', () => {
  let T: Tenant;
  beforeAll(async () => {
    T = await company('UBL uploaden');
  });

  it('gives the reason per file, and still takes the good ones', async () => {
    const files = await uploadUbl(T.ctx, 'sales', [
      SALE,
      { number: 'V-2', currency: 'USD' },
      { number: 'V-3', totals: { inclusive: 99999 } },
      { number: 'V-4', seller: SUPPLIER },
      { number: 'V-5', seller: SUPPLIER, buyer: OWN },
      { number: 'V-6', prolog: '<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]>' },
      { root: 'CreditNote', number: 'C-1' },
    ]);
    expect(files.map((f) => f.status)).toEqual(['invoice', 'error', 'error', 'error', 'error', 'error', 'credit']);
    const text = files.map((f) => f.message ?? '');
    expect(text[1]).toMatch(/USD/);
    expect(text[3]).toMatch(/verstuurd door Drukkerij Letter, niet door jouw bedrijf/);
    expect(text[4]).toMatch(/inkoopfactuur.*bij de inkoopfacturen/);
    expect(text[6]).toMatch(/Creditfactuur C-1 van EUR 121,00 wordt niet overgenomen/);
    const stored = await asOwner(`select 1 from documents where administration_id = $1 and kind = 'ubl_invoice'`, [T.administrationId]);
    expect(stored.rowCount).toBe(1);
  });

  it('reads a zip, and names what it leaves out', async () => {
    const enc = new TextEncoder();
    const zip = createZip([
      { name: 'map/V-10.xml', data: ublBytes({ ...SALE, number: 'V-10' }) },
      { name: 'V-11.UBL', data: ublBytes({ ...SALE, number: 'V-11' }) },
      { name: 'V-10.pdf', data: enc.encode('%PDF') },
      { name: 'nog.zip', data: createZip([{ name: 'a.xml', data: ublBytes() }]) },
      { name: 'kapot.xml', data: enc.encode('<Invoice') },
      { name: '__MACOSX/._V-10.xml', data: enc.encode('x') },
    ]);
    const { files } = await uploadOpeningInvoices(T.ctx, { side: 'sales', files: [{ filename: 'export.zip', bytes: zip }] });
    expect(Object.fromEntries(files.map((f) => [f.filename.replace('export.zip / ', ''), f.status]))).toEqual({ 'map/V-10.xml': 'invoice', 'V-11.UBL': 'invoice', 'V-10.pdf': 'skipped', 'nog.zip': 'error', 'kapot.xml': 'error' });
    // A path in a zip is only text: the stored name has none.
    const names = await asOwner<{ original_filename: string }>(`select original_filename from documents where administration_id = $1 and original_filename like 'V-1%'`, [T.administrationId]);
    expect(names.rows).toHaveLength(3);
    expect(names.rows.every((r) => !r.original_filename.includes('/'))).toBe(true);
    // A path that climbs is no normal export: the whole zip is refused. Our own writer does not make one, so it is patched in.
    const good = createZip([{ name: 'XX-XX-V-12.xml', data: ublBytes({ ...SALE, number: 'V-12' }) }]);
    const climbs = Buffer.from(Buffer.from(good).toString('latin1').replaceAll('XX-XX-V-12.xml', '../../V-12.xml'), 'latin1');
    expect((await uploadOpeningInvoices(T.ctx, { side: 'sales', files: [{ filename: 'pad.zip', bytes: climbs }] })).files).toMatchObject([{ filename: 'pad.zip', status: 'error', message: expect.stringMatching(/ongeldige naam/) }]);
  });

  it('refuses a zip bomb and too many files, and stores nothing of them', async () => {
    const bomb = createZip([{ name: 'groot.xml', data: new Uint8Array(9 * 1024 * 1024) }]);
    const [f] = (await uploadOpeningInvoices(T.ctx, { side: 'sales', files: [{ filename: 'bom.zip', bytes: bomb }] })).files;
    expect(f).toMatchObject({ status: 'error', documentId: null });
    const many = createZip(Array.from({ length: MAX_UBL_FILES + 1 }, (_, i) => ({ name: `${i}.xml`, data: randomBytes(8) })));
    expect(await refusal(uploadOpeningInvoices(T.ctx, { side: 'sales', files: [{ filename: 'veel.zip', bytes: many }] }))).toMatch(/hoogstens 250/);
  });

  it('leaves out an invoice that the file says is paid', async () => {
    const [f] = await uploadUbl(T.ctx, 'sales', [{ ...SALE, number: 'V-20', totals: { prepaid: 12100 } }]);
    expect(f).toMatchObject({ status: 'skipped', documentId: null, message: expect.stringMatching(/al helemaal betaald/) });
  });

  it('counts the unpacked size over all zips of one upload', async () => {
    // 9 MB per file, of which 1 MB does not pack: far below the ratio of 100. Twelve zips are more than 100 MB together.
    const xml = new TextEncoder().encode(randomBytes(750_000).toString('base64') + ' '.repeat(8_000_000));
    const zips = Array.from({ length: 12 }, (_, i) => ({ filename: `${i}.zip`, bytes: createZip([{ name: `${i}.xml`, data: xml }]) }));
    const { files } = await uploadOpeningInvoices(T.ctx, { side: 'sales', files: zips });
    // The first eleven are read, and are no invoice.
    expect(files.map((f) => /te groot/.test(f.message ?? ''))).toEqual([...Array.from({ length: 11 }, () => false), true]);
  });
});

describe('checking the invoices', () => {
  it('takes at most what the file says is still to be paid', async () => {
    const t = await company('UBL deels betaald');
    const [f] = await uploadUbl(t.ctx, 'sales', [{ ...SALE, vat: [['S', '21.00', 100000, 21000]], totals: { prepaid: 50000 } }]);
    expect(f!.invoice).toMatchObject({ totalCents: 121000, payableCents: 71000 });
    const input = async (openCents: number) => ({ startYear: 2025, balances: await balancesOf(t.ctx, { '1100': 71000, '0500': -71000 }), sales: [openSale(f!, openCents)] });
    for (const cents of [71001, 121000]) {
      expect((await problemsOf(t.ctx, await input(cents))).map((p) => p.message)).toEqual([expect.stringMatching(/hoogstens EUR 710,00. Volgens het bestand is van het totaal van EUR 1.210,00 de rest al betaald/)]);
      expect(await refusal(confirmOpeningBalance(t.ctx, await input(cents)))).toMatch(/hoogstens EUR 710,00/);
    }
    // 210 x 710 / 1210 = 123,22.
    expect((await confirmOpeningBalance(t.ctx, await input(71000))).warnings.join(' ')).toMatch(/ongeveer EUR 123,22 btw/);
  });

  it('asks to confirm the company when the file has nothing to compare', async () => {
    const t = await company('UBL zonder nummers');
    const [f] = await uploadUbl(t.ctx, 'sales', [{ ...SALE, seller: { name: 'Voorbeeldstudio', kvk: null, vatId: null } }]);
    expect(f).toMatchObject({ status: 'invoice', invoice: { ownCompanyUnknown: true, ownCompanyName: 'Voorbeeldstudio' } });
    const input = { startYear: 2025, balances: await balancesOf(t.ctx, { '1100': 12100, '0500': -12100 }), sales: [openSale(f!)] };
    expect(await problemsOf(t.ctx, input)).toMatchObject([{ step: 'sales', key: f!.documentId, message: expect.stringMatching(/niet te zien of die van jouw bedrijf is/) }]);
    expect(await problemsOf(t.ctx, { ...input, sales: [{ ...openSale(f!), ownCompanyConfirmed: true }] })).toEqual([]);
    // The company is changed after uploading: the file is checked again.
    const [other] = await uploadUbl(t.ctx, 'sales', [{ ...SALE, number: 'V-9' }]);
    await updateAdministration(t.ctx, { kvkNumber: '99999990', vatId: null });
    expect((await problemsOf(t.ctx, { ...input, sales: [openSale(other!)] }))[0]!.message).toMatch(/niet door jouw bedrijf/);
  });

  it('refuses doubles, dates after the start, wrong amounts and a VAT code that does not fit', async () => {
    const t = await company('UBL controles');
    const sales = await uploadUbl(t.ctx, 'sales', [SALE, { ...SALE, dueDate: '2025-02-01' }, { ...SALE, number: 'V-2', date: '2025-01-01' }, { ...SALE, number: 'V-3', vat: [['E', '0', 10000, 0]] }]);
    const purchases = await uploadUbl(t.ctx, 'purchases', [PURCHASE, { ...PURCHASE, dueDate: null }]);
    const v9 = await vatCodeId(t.administrationId, 'V9');
    const problems = await problemsOf(t.ctx, {
      startYear: 2025, balances: await balancesOf(t.ctx, { '1000': 100, '0500': -100 }),
      sales: [{ ...openSale(sales[0]!), vatCodeIds: [v9] }, openSale(sales[1]!, 12101), openSale(sales[2]!, 0), openSale(sales[3]!)],
      purchases: purchases.map((p) => openPurchase(p)),
      manualPurchases: [{ supplierName: 'Drukkerij Letter', invoiceNumber: 'i-1', invoiceDate: '2024-12-02', totalCents: 5000, openCents: 5000 }, { supplierName: '', invoiceNumber: '', invoiceDate: '2024-12-02', totalCents: 1, openCents: 1 }],
    });
    const of = (key: string | null) => problems.filter((p) => p.key === key).map((p) => p.message).join(' ');
    expect(of(sales[0]!.documentId)).toMatch(/V9|9%/);
    expect(of(sales[1]!.documentId)).toMatch(/twee keer.*hoogstens EUR 121,00/);
    expect(of(sales[2]!.documentId)).toMatch(/is van 01-01-2025.*meer dan EUR 0,00/);
    expect(of(sales[3]!.documentId)).toMatch(/Kies de btw-code voor EUR 100,00 tegen 0%/);
    expect(of(purchases[1]!.documentId)).toMatch(/komt twee keer voor/);
    expect(of('manual:1')).toMatch(/Vul de leverancier/);
  });

  it('refuses an invoice that is in Daelder already, also after a start year with later bookings', async () => {
    const t = await company('UBL al bekend');
    const [f] = await uploadUbl(t.ctx, 'sales', [{ ...SALE, number: '2025-0001' }]);
    await completeOnboarding(t.ctx, { legalForm: 'sole_proprietorship', vatPeriod: 'quarter', addressLine1: 'Kade 1', postalCode: '1011 AA', city: 'Amsterdam', kvkNumber: OWN.kvk, vatId: OWN.vatId, iban: 'NL91ABNA0417164300', name: OWN.name });
    const customer = await dutchCustomer(t.ctx);
    const own = await finalInvoice(t.ctx, customer.id, { invoiceDate: '2025-02-10', amountCents: 10000 });
    expect(own.number).toBe('2025-0001');
    const input = { startYear: 2025, balances: await balancesOf(t.ctx, { '1100': 12100, '0500': -12100 }), sales: [openSale(f!)] };
    expect((await problemsOf(t.ctx, input)).map((p) => p.message)).toEqual(['Factuur 2025-0001 staat al in Daelder.']);
    // Bookings after the start are no problem: the start can come later than the first invoice.
    await startWith(t.ctx, 2025, { '1000': 50000, '0500': -50000 });
    expect(await balances(t.ctx, '2025-12-31')).toMatchObject({ '1000': 50000, '1100': 12100 });
  });

  it('uses only files that were uploaded for this, of this administration', async () => {
    const A = await company('UBL isolatie A');
    const B = await company('UBL isolatie B');
    const [f] = await uploadUbl(A.ctx, 'sales', [SALE]);
    const foreignAccount = await accountId(A.administrationId, '1000');
    const bal = await balancesOf(B.ctx, { '1100': 12100, '0500': -12100 });
    expect(await refusal(previewOpeningBalance(B.ctx, { startYear: 2025, balances: bal, sales: [openSale(f!)] }))).toMatch(/Factuurbestand/);
    expect(await refusal(confirmOpeningBalance(B.ctx, { startYear: 2025, balances: bal, purchases: [openPurchase(f!)] }))).toMatch(/Factuurbestand/);
    expect(await refusal(confirmOpeningBalance(B.ctx, { startYear: 2025, balances: [{ ledgerAccountId: foreignAccount, amountCents: 1 }, { ledgerAccountId: bal[1]!.ledgerAccountId, amountCents: -1 }] }))).toMatch(/bestaat niet in deze administratie/);
    // A VAT code of A is not one of B.
    const [own] = await uploadUbl(B.ctx, 'sales', [SALE]);
    expect((await problemsOf(B.ctx, { startYear: 2025, balances: bal, sales: [{ ...openSale(own!), vatCodeIds: [await vatCodeId(A.administrationId, 'V21')] }] }))[0]!.message).toMatch(/Kies de btw-code/);
    await startWith(A.ctx, 2025, { '1100': 12100, '0500': -12100 }, { sales: [openSale(f!)] });
    expect((await getOpeningBalanceSetup(B.ctx)).blocker).toBeNull();
    await startWith(B.ctx, 2025, { '1100': 12100, '0500': -12100 }, { sales: [openSale(own!)] });
    const seen = async (t: Tenant) => (await listOpenItems(t.ctx)).items.map((i) => i.documentId);
    expect(await seen(A)).toHaveLength(1);
    expect(await seen(A)).not.toEqual(await seen(B));
    const auditfile = await uploadLedgerFile(A.ctx, { filename: 'a.xaf', bytes: XAF_40 });
    expect(await refusal(previewOpeningBalance(A.ctx, { startYear: 2025, balances: [], purchases: [{ documentId: auditfile.documentId, openCents: 1 }] }))).toMatch(/Factuurbestand/);
  });
});

describe('when a start is possible', () => {
  it('refuses a year that has not begun, too early a year, and earlier bookings', async () => {
    const t = await company('Start jaar');
    const next = Number(todayInNetherlands().slice(0, 4)) + 1;
    const bal = await balancesOf(t.ctx, { '1000': 100, '0500': -100 });
    expect(await refusal(confirmOpeningBalance(t.ctx, { startYear: next, balances: bal }))).toMatch(new RegExp(`Beginnen op 1 januari ${next} kan vanaf die dag`));
    expect(await refusal(confirmOpeningBalance(t.ctx, { startYear: 1990, balances: bal }))).toMatch(/Beginnen kan vanaf/);
    const draft = await createManualEntryDraft(t.ctx, { date: '2024-12-31', description: 'Eerder', lines: [{ ledgerAccountId: bal[0]!.ledgerAccountId, amountCents: 100 }, { ledgerAccountId: bal[1]!.ledgerAccountId, amountCents: -100 }] });
    await postManualEntry(t.ctx, { id: draft.id });
    expect(await refusal(confirmOpeningBalance(t.ctx, { startYear: 2025, balances: bal }))).toMatch(/al boekingen van vóór 1 januari 2025/);
  });

  it('refuses a closed first quarter, and an administration that began with an auditfile', async () => {
    const t = await company('Start afgesloten');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2025-01-01' });
    await closeVatQuarter(t.ctx, { year: 2025, quarter: 1 });
    const bal = await balancesOf(t.ctx, { '1000': 100, '0500': -100 });
    expect(await refusal(confirmOpeningBalance(t.ctx, { startYear: 2025, balances: bal }))).toMatch(/01-01-2025 t\/m 31-03-2025 is al afgesloten/);
    const x = await company('Start na auditfile');
    await importAuditfile(x.ctx);
    expect((await getOpeningBalanceSetup(x.ctx)).blocker).toMatch(/al een beginbalans uit de auditfile van 2025/);
    expect(await refusal(startWith(x.ctx, 2026, { '1000': 100, '0500': -100 }))).toMatch(/al een beginbalans uit de auditfile van 2025/);
  });

  it('refuses a balance that does not balance and accounts that do not belong on it', async () => {
    const t = await company('Start balans');
    expect(await refusal(startWith(t.ctx, 2025, { '1000': 10000, '0500': -9999 }))).toMatch(/niet in evenwicht: debet is EUR 100,00 en credit EUR 99,99, een verschil van EUR 0,01/);
    expect(await refusal(startWith(t.ctx, 2025, {}))).toMatch(/Vul de beginbalans in/);
    const text = await refusal(startWith(t.ctx, 2025, { '1000': 400, '8000': -100, '0510': -100, '1500': -100, '1400': -100 }));
    expect(text).toMatch(/8000 .* begint elk jaar op 0/);
    expect(text).toMatch(/0510 .* begint elk jaar op 0. Tel het bedrag van eerdere jaren op bij 0500 Eigen vermogen/);
    expect(text).toMatch(/Btw-afdracht en niet op 1500/);
    expect(text).toMatch(/Btw-afdracht en niet op 1400/);
    const setup = await getOpeningBalanceSetup(t.ctx);
    expect(setup.accounts.map((a) => a.code)).toEqual(expect.arrayContaining(['0500', '1000', '1100', '1550', '1600']));
    expect(setup.accounts.filter((a) => ['0510', '0520', '1400', '1500', '8000'].includes(a.code))).toEqual([]);
  });

  it('two starts at the same moment: one wins', async () => {
    const t = await company('Start tegelijk');
    const r = await Promise.allSettled([1, 2].map((n) => startWith(t.ctx, 2025, { '1000': n * 100, '0500': -n * 100 })));
    expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await asOwner('select 1 from journal_entries where administration_id = $1', [t.administrationId])).rowCount).toBe(1);
  });
});

describe('every legal form', () => {
  it('bv: share capital and result still to be appropriated; the decision about the year before the start works', async () => {
    const ctx = await createPrivateLimited({ name: 'Beginbalans bv', vatPeriod: 'quarter' });
    expect((await getOpeningBalanceSetup(ctx)).suggestedStartYear).toBe(2024);
    await startWith(ctx, 2025, { '1000': 1000000, '0600': -100000, '0650': -400000, '0660': -300000, '1700': -200000 });
    const draft = await createResultAppropriationDraft(ctx, { year: 2024, date: '2025-05-01', dividendWithTaxCents: 100000 });
    await postManualEntry(ctx, { id: draft.id });
    // 3000 result: 850 dividend, 150 dividend tax, 2000 to the reserves.
    expect(await balances(ctx, '2025-05-01')).toEqual({ '1000': 1000000, '0600': -100000, '0650': -600000, '1700': -200000, '1730': -85000, '1740': -15000 });
  });

  it('vof: the capital per partner, and no private accounts', async () => {
    const ctx = await createPartnership({ name: 'Beginbalans vof', vatPeriod: 'quarter', partners: [{ name: 'Anna Voorbeeld', profitSharePpm: 600000 }, { name: 'Bram Voorbeeld', profitSharePpm: 400000 }] });
    const { rows } = await asOwner<{ code: string; partner_role: string }>(`select code, partner_role from ledger_accounts where administration_id = $1 and partner_role is not null order by code`, [ctx.administrationId]);
    const capital = rows.filter((r) => r.partner_role === 'capital').map((r) => r.code);
    expect(capital).toHaveLength(2);
    const setup = await getOpeningBalanceSetup(ctx);
    expect(setup.accounts.map((a) => a.code)).toEqual(expect.arrayContaining(capital));
    expect(setup.accounts.filter((a) => rows.some((r) => r.partner_role !== 'capital' && r.code === a.code))).toEqual([]);
    expect(setup.refusedAccounts.join(' ')).toMatch(/begint elk jaar op 0.*kapitaal van de vennoten/);
    await startWith(ctx, 2025, { '1000': 500000, [capital[0]!]: -300000, [capital[1]!]: -200000 });
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(ctx, { year: 2025, quarter });
    const partners = await asOwner<{ id: string }>('select id from partners where administration_id = $1', [ctx.administrationId]);
    await closeFiscalYear(ctx, { year: 2025, distribution: partners.rows.map((p) => ({ partnerId: p.id, amountCents: 0 })) });
    expect(await balances(ctx, '2026-01-01')).toEqual({ '1000': 500000, [capital[0]!]: -300000, [capital[1]!]: -200000 });
  });

  it('stichting without VAT returns: no VAT accounts, no invoices with VAT; advances need a person afterwards', async () => {
    const ctx = await createFoundation({ name: 'Beginbalans stichting', vatPeriod: 'none' });
    const setup = await getOpeningBalanceSetup(ctx);
    expect(setup.withVat).toBe(false);
    expect(setup.accounts.filter((a) => ['1400', '1500', '1550'].includes(a.code))).toEqual([]);
    expect(await refusal(startWith(ctx, 2025, { '1000': 100, '1550': -100 }))).toMatch(/doet geen btw-aangifte/);
    const own = { name: 'Beginbalans stichting', kvk: '12345678', vatId: null };
    const [withVat, without] = await uploadUbl(ctx, 'sales', [{ ...SALE, seller: own }, { ...SALE, number: 'V-2', seller: own, vat: [['E', '0', 10000, 0]] }]);
    const [bill] = await uploadUbl(ctx, 'purchases', [{ ...PURCHASE, buyer: own }]);
    const bal = await balancesOf(ctx, { '1000': 50000, '1100': 10000, '1600': -12100, '1650': -5000, '0800': -42900 });
    expect((await problemsOf(ctx, { startYear: 2025, balances: bal, sales: [openSale(withVat!)] })).map((p) => p.message).join(' ')).toMatch(/doet geen btw-aangifte. Zo'n factuur kan Daelder hier niet overnemen/);
    const code = setup.salesVatCodes[0]!;
    const result = await confirmOpeningBalance(ctx, { startYear: 2025, balances: bal, sales: [{ ...openSale(without!), vatCodeIds: [code.id] }], purchases: [openPurchase(bill!)] });
    expect(result.warnings.join(' ')).toMatch(/voorgeschoten bedragen staat EUR 50,00 zonder persoon/);
    // Without VAT returns the VAT on the bill is part of the cost.
    expect((await asOwner<{ vat: number; subtotal: number }>('select vat_cents::int as vat, subtotal_cents::int as subtotal from purchase_documents where administration_id = $1', [ctx.administrationId])).rows).toEqual([{ vat: 0, subtotal: 12100 }]);
    await closeFiscalYear(ctx, { year: 2025 });
    expect((await balances(ctx, '2026-01-01'))['0800']).toBe(-42900);
  });

  it('nothing before the legal form is chosen', async () => {
    const { db, close } = ownerDb(ownerUrl());
    const { userId } = await createTenant('Zonder rechtsvorm');
    try {
      const administrationId = await db.transaction((tx) => createAdministration(tx, { name: 'Nieuw', ownerUserId: userId, legalForm: null }));
      const ctx: Ctx = { userId, administrationId, source: 'ui', requestId: randomUUID() };
      expect(await refusal(getOpeningBalanceSetup(ctx))).toMatch(/rechtsvorm/);
      expect(await refusal(confirmOpeningBalance(ctx, { startYear: 2025, balances: [] }))).toMatch(/rechtsvorm/);
    } finally {
      await close();
    }
  });
});

describe('a year with a result after the start', () => {
  /** Sums worked out by hand: debit positive, in cents. */
  const book = async (ctx: Ctx, date: string, lines: Record<string, number>) => {
    const draft = await createManualEntryDraft(ctx, { date, description: 'Boeking', lines: await Promise.all(Object.entries(lines).map(async ([code, amountCents]) => ({ ledgerAccountId: await accountId(ctx.administrationId, code), amountCents }))) });
    await postManualEntry(ctx, { id: draft.id });
  };
  const closeQuarters = async (ctx: Ctx) => {
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(ctx, { year: 2025, quarter });
  };

  it('vof: the result and the private accounts go to the capital that came in with the opening balance', async () => {
    const ctx = await createPartnership({ name: 'Resultaat vof', vatPeriod: 'quarter', partners: [{ name: 'Anna Voorbeeld', profitSharePpm: 600000 }, { name: 'Bram Voorbeeld', profitSharePpm: 400000 }] });
    const { rows } = await asOwner<{ code: string; partner_role: string; name: string; partner_id: string }>(
      'select a.code, a.partner_role, p.name, p.id as partner_id from ledger_accounts a join partners p on p.id = a.partner_id where a.administration_id = $1', [ctx.administrationId]);
    const of = (name: string, role: string) => rows.find((r) => r.name === name && r.partner_role === role)!;
    const [anna, bram] = [of('Anna Voorbeeld', 'capital'), of('Bram Voorbeeld', 'capital')];
    await startWith(ctx, 2025, { '1000': 500000, [anna.code]: -300000, [bram.code]: -200000 });
    await book(ctx, '2025-03-01', { '1000': 100101, '8000': -100101 });
    await book(ctx, '2025-04-01', { '4500': 30000, '1000': -30000 });
    await book(ctx, '2025-05-01', { [of('Anna Voorbeeld', 'withdrawals').code]: 10000, '1000': -10000 });
    await closeQuarters(ctx);
    // Result 1001,01 - 300 = 701,01: 60% is 420,61 and 40% is 280,40.
    const closing = await closeFiscalYear(ctx, { year: 2025, distribution: [{ partnerId: anna.partner_id, amountCents: 42061 }, { partnerId: bram.partner_id, amountCents: 28040 }] });
    expect(closing).toMatchObject({ resultCents: 70101, priorYearsResultCents: 0 });
    // Bank 5000 + 1001,01 - 300 - 100. Anna 3000 + 420,61 - 100, Bram 2000 + 280,40.
    expect(await balances(ctx, '2026-01-01')).toEqual({ '1000': 560101, [anna.code]: -332061, [bram.code]: -228040 });
  });

  it('bv: the result waits on its own account, next to the reserves of before the start', async () => {
    const ctx = await createPrivateLimited({ name: 'Resultaat bv', vatPeriod: 'quarter' });
    const [f] = await uploadUbl(ctx, 'sales', [{ ...SALE, seller: { name: 'Resultaat bv', kvk: '12345678' }, vat: [['S', '21.00', 100000, 21000]] }]);
    await startWith(ctx, 2025, { '1000': 879000, '1100': 121000, '0600': -100000, '0650': -600000, '1700': -300000 }, { sales: [openSale(f!)] });
    await book(ctx, '2025-03-01', { '1000': 200000, '8000': -200000 });
    await book(ctx, '2025-04-01', { '4500': 50000, '1000': -50000 });
    await book(ctx, '2025-12-31', { '9000': 28500, '1700': -28500 });
    await closeQuarters(ctx);
    // 2000 - 500 - 285 tax = 1215. The old invoice of 1000 + 210 is in no result and no return.
    expect(await closeFiscalYear(ctx, { year: 2025 })).toMatchObject({ resultCents: 121500, priorYearsResultCents: 0 });
    expect((await getVatReport(ctx, { year: 2025 })).totalCents).toBe(0);
    // Bank 8790 + 2000 - 500, tax 3000 + 285.
    expect(await balances(ctx, '2026-01-01')).toEqual({ '1000': 1029000, '1100': 121000, '0600': -100000, '0650': -600000, '0660': -121500, '1700': -328500 });
    const draft = await createResultAppropriationDraft(ctx, { year: 2025, date: '2026-05-01' });
    await postManualEntry(ctx, { id: draft.id });
    expect(await balances(ctx, '2026-05-01')).toMatchObject({ '0650': -721500 });
  });
});

describe('crediting an invoice whose VAT was calculated by other software (B167)', () => {
  let T: Tenant;
  let line: (code: string, cents: number) => Promise<{ description: string; unitPriceCents: number; vatCodeId: string; revenueAccountId: string }>;
  let idOf: (number: string) => string;
  beforeAll(async () => {
    T = await company('Afgeronde btw');
    await updateAdministration(T.ctx, { legalName: OWN.name, addressLine1: 'Dorpsstraat 1', postalCode: '3511 AA', city: 'Utrecht', iban: 'NL91ABNA0417164300' });
    line = async (code, cents) => ({ description: 'Correctie', unitPriceCents: cents, vatCodeId: await vatCodeId(T.administrationId, code), revenueAccountId: await accountId(T.administrationId, '8000') });
    const files = await uploadUbl(T.ctx, 'sales', [
      { ...SALE, number: 'R-1', vat: [['S', '21.00', 306, 63]] },
      { ...SALE, number: 'R-2', vat: [['S', '21.00', 297, 63]] },
      { ...SALE, number: 'R-3', vat: [['S', '21.00', 297, 63], ['S', '9.00', 1050, 94]] },
      { ...SALE, number: 'R-4', vat: [['S', '21.00', 100000, 21000]] },
    ]);
    // 3,69 + 3,60 + 15,04 + 400 of 1210.
    await startWith(T.ctx, 2025, { '1100': 42233, '0500': -42233 }, { sales: files.map((f, i) => openSale(f, i === 3 ? 40000 : undefined)) });
    const { items } = await listSalesInvoices(T.ctx);
    idOf = (number) => items.find((i) => i.number === number)!.id;
  });
  const credit = async (number: string, lines: Awaited<ReturnType<typeof line>>[]) => {
    const { id } = await createCreditNoteDraft(T.ctx, { invoiceId: idOf(number), invoiceDate: '2025-02-01' });
    const draft = await updateSalesInvoiceDraft(T.ctx, { id, lines });
    const final = await finalizeSalesInvoice(T.ctx, { id });
    // The draft, the final note and the journal entry say the same.
    expect([final.subtotalCents, final.vatCents, final.totalCents]).toEqual([draft.subtotalCents, draft.vatCents, draft.totalCents]);
    const { rows } = await asOwner<{ total: number; vat: number }>(
      `select -sum(l.amount_cents) filter (where a.system_role = 'debtors')::int as total, coalesce(sum(l.amount_cents) filter (where a.system_role = 'vat_payable'), 0)::int as vat
         from journal_entries e join journal_lines l on l.entry_id = e.id join ledger_accounts a on a.id = l.ledger_account_id where e.sales_invoice_id = $1`, [id]);
    expect(rows).toEqual([{ total: final.totalCents, vat: final.vatCents }]);
    return { vat: final.vatCents, open: (await getSalesInvoice(T.ctx, idOf(number))).openCents };
  };

  it('a full credit clears the invoice exactly', async () => {
    expect(await credit('R-1', [await line('V21', 306)])).toEqual({ vat: 63, open: 0 });
    expect(await credit('R-2', [await line('V21', 297)])).toEqual({ vat: 63, open: 0 });
  });

  it('the preview of the PDF shows the same amounts', async () => {
    const { id } = await createCreditNoteDraft(T.ctx, { invoiceId: idOf('R-3'), invoiceDate: '2025-02-01' });
    await updateSalesInvoiceDraft(T.ctx, { id, lines: [await line('V21', 297), await line('V9', 1050)] });
    const { text } = await extractText(new Uint8Array((await getSalesInvoicePdf(T.ctx, id)).bytes), { mergePages: true });
    // Our own calculation gives 0,62 + 0,95 and 15,04 is only right with 0,63 + 0,94.
    expect(text.replace(/\s+/g, ' ')).toMatch(/0,63.*0,94.*15,04/);
  });

  it('also in parts and with several codes', async () => {
    expect(await credit('R-3', [await line('V21', 100)])).toEqual({ vat: 21, open: 1504 - 121 });
    expect(await credit('R-3', [await line('V9', 1050)])).toEqual({ vat: 94, open: 1504 - 121 - 1144 });
    expect(await credit('R-3', [await line('V21', 197)])).toEqual({ vat: 42, open: 0 });
    // All three invoices: base 3,06 + 2,97 + 2,97 at 21% and 10,50 at 9%, with exactly the VAT of the files.
    const vat = await getVatReport(T.ctx, { from: '2025-01-01', to: '2025-03-31' });
    expect(vat.rubrics['1a']).toMatchObject({ baseCents: -900, vatCents: -189 });
    expect(vat.rubrics['1b']).toMatchObject({ baseCents: -1050, vatCents: -94 });
  });

  it('tells a draft what was open at the start, so the screen can warn', async () => {
    const draft = await createCreditNoteDraft(T.ctx, { invoiceId: idOf('R-4'), invoiceDate: '2025-02-02' });
    expect(draft.openingInvoice).toEqual({ vat: [{ vatCode: 'V21', rateBps: 2100, baseCents: 100000, vatCents: 21000 }], openAtStartCents: 40000, creditedCents: 0 });
    expect((await getSalesInvoice(T.ctx, idOf('R-4'))).openingInvoice).toBeNull();
  });

  it('an ordinary invoice is credited as before', async () => {
    const customer = await dutchCustomer(T.ctx);
    const own = await finalInvoice(T.ctx, customer.id, { invoiceDate: '2025-02-10', amountCents: 306 });
    const draft = await createCreditNoteDraft(T.ctx, { invoiceId: own.id, invoiceDate: '2025-02-11' });
    expect(draft).toMatchObject({ openingInvoice: null, vatCents: 64, totalCents: 370 });
  });

  it('a service delivered before the start and invoiced after it is refused with what to do', async () => {
    const customer = await createContact(T.ctx, { companyName: 'Kunde GmbH', addressLine1: 'Weg 1', postalCode: '10115', city: 'Berlin', countryCode: 'DE', vatId: 'DE123456789' });
    const draft = await createSalesInvoiceDraft(T.ctx, { contactId: customer.id, invoiceDate: '2025-01-05', deliveryDate: '2024-12-20', lines: [await line('VEUD', 10000)] });
    expect(await refusal(finalizeSalesInvoice(T.ctx, { id: draft.id }))).toMatch(/telt de leverdatum, en die ligt voor de beginbalans.*verwerk hem in je vorige pakket/);
    await updateSalesInvoiceDraft(T.ctx, { id: draft.id, deliveryDate: '2025-01-02' });
    await finalizeSalesInvoice(T.ctx, { id: draft.id });
  });
});

describe('after the start', () => {
  let T: Tenant;
  let documentId: string;
  beforeAll(async () => {
    T = await company('Na de start');
    const [sale] = await uploadUbl(T.ctx, 'sales', [SALE]);
    const [bill] = await uploadUbl(T.ctx, 'purchases', [PURCHASE]);
    documentId = sale!.documentId!;
    await startWith(T.ctx, 2025, { '1000': 500000, '1100': 12100, '1550': -20000, '1600': -12100, '0500': -480000 }, { sales: [openSale(sale!)], purchases: [openPurchase(bill!)] });
  });

  it('takes no more files', async () => {
    const count = async () => (await asOwner('select 1 from documents where administration_id = $1', [T.administrationId])).rowCount;
    const before = await count();
    expect(await refusal(uploadUbl(T.ctx, 'sales', [{ ...SALE, number: 'V-LAAT' }]))).toMatch(/al begonnen met een beginbalans op 1 januari 2025/);
    expect(await count()).toBe(before);
  });

  it('closes, reopens and closes the start year again; the opening balance stays as it was', async () => {
    const before = await getTrialBalance(T.ctx, { year: 2025 });
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(T.ctx, { year: 2025, quarter });
    await closeFiscalYear(T.ctx, { year: 2025 });
    const { db, close } = ownerDb(ownerUrl());
    try {
      await reopenPeriod(db, { administrationId: T.administrationId, email: `${T.userId}@example.test`, reason: 'Vergeten bon', target: { kind: 'year', year: 2025 } }, { confirm: true });
    } finally {
      await close();
    }
    expect((await getTrialBalance(T.ctx, { year: 2025 })).items.map((i) => i.closingBalanceCents)).toEqual(before.items.map((i) => i.closingBalanceCents));
    await closeFiscalYear(T.ctx, { year: 2025 });
    expect(await balances(T.ctx, '2026-01-01')).toEqual({ '1000': 500000, '1100': 12100, '1550': -20000, '1600': -12100, '0500': -480000 });
  });

  it('goes out as an auditfile with the same balances and open items', async () => {
    const f = await exportAuditfile(T.ctx, 2025);
    const into = await expectSameBooks(T.ctx, 2025, f.xml, 'sole');
    const open = async (c: Ctx) => {
      const r = await listOpenItems(c, { date: '2025-12-31' });
      return [r.receivables.totalCents, r.payables.totalCents];
    };
    expect(await open(into)).toEqual(await open(T.ctx));
  });

  it('the tables and the original files go out with an export', async () => {
    const exported = async (kind: 'tables_csv' | 'documents_zip') => readZip((await readDocument(T.ctx, (await requestExport(T.ctx, { kind })).id)).bytes);
    const tables = await exported('tables_csv');
    const start = parseCsv(tables.get('ledger_imports.csv')!.toString('utf8'));
    expect(start.rows).toHaveLength(1);
    expect(start.rows[0]![start.header.indexOf('format')]).toBe('opening_balance');
    const invoices = parseCsv(tables.get('sales_invoices.csv')!.toString('utf8'));
    expect(invoices.rows[0]![invoices.header.indexOf('source_document_id')]).toBe(documentId);
    const files = [...(await exported('documents_zip')).entries()].filter(([name]) => name.includes('/ubl_invoice/'));
    expect(files.map(([, b]) => b.toString('utf8')).sort()).toEqual([ubl(SALE), ubl(PURCHASE)].sort());
  });
});
