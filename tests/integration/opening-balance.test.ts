import '../helpers/storage';
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { getAdministration, updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, createBankAccount, importBankFile, listBankTransactions } from '../../src/services/bank';
import { closeFiscalYear, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { createContact, listContacts } from '../../src/services/contacts';
import { ServiceError } from '../../src/services/context';
import { readDocument } from '../../src/services/documents';
import { reverseJournalEntry } from '../../src/services/journal';
import { listLedgerImports, uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { type OpeningBalanceInput, type UploadedInvoice, confirmOpeningBalance, getOpeningBalanceSetup, previewOpeningBalance } from '../../src/services/opening-balance';
import { getPurchaseDocument, listPurchaseDocuments, reversePurchaseDocument } from '../../src/services/purchases';
import { getBalanceSheet, getProfitAndLoss, getTrialBalance, getVatReport, listOpenItems } from '../../src/services/reports';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice, listSalesInvoices, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import verwacht from '../fixtures/verwacht/beginbalans-ubl.json';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { XAF_40 } from '../helpers/ledger-import';
import { balancesOf, openPurchase, openSale, uploadUbl } from '../helpers/opening-balance';
import { OWN, type UblSpec, ubl, ublCredit384 } from '../helpers/ubl';

// Issue #36: start with a typed opening balance and open invoices from UBL. The outcomes are worked out by hand in
// tests/fixtures/verwacht/beginbalans-ubl.json.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const IBAN = 'NL13TEST0123456789';
const SUPPLIER = { name: 'Drukkerij Letter', kvk: '55555555', vatId: 'NL555555555B01' };
const COMPANY = { legalName: OWN.name, addressLine1: 'Dorpsstraat 1', postalCode: '3511 AA', city: 'Utrecht', kvkNumber: OWN.kvk, vatId: OWN.vatId, iban: 'NL91ABNA0417164300' };

async function company(name: string): Promise<Tenant> {
  const t = await createTenant(name);
  await updateAdministration(t.ctx, COMPANY);
  return t;
}
const refused = async (p: Promise<unknown>): Promise<ServiceError> => {
  const e: unknown = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ServiceError);
  return e as ServiceError;
};
const messages = (e: ServiceError) => (e.details as { message: string }[] | undefined)?.map((d) => d.message).join(' ') ?? e.message;
const byCode = (trial: { items: readonly { code: string; closingBalanceCents: number }[] }) => Object.fromEntries(trial.items.filter((r) => r.closingBalanceCents !== 0).map((r) => [r.code, r.closingBalanceCents]));
/** The rubrics of a return that are not empty. */
const filled = (report: { rubrics: Record<string, { baseCents: number; vatCents: number }> }) => Object.fromEntries(Object.entries(report.rubrics).filter(([, r]) => r.baseCents !== 0 || r.vatCents !== 0));

const SALES: UblSpec[] = [
  { number: 'F2024-0039', date: '2024-10-01', dueDate: '2024-10-31', vat: [['S', '21.00', 70000, 14700]] },
  { number: 'F2024-0040', date: '2024-12-02', dueDate: '2025-01-01', vat: [['S', '21.00', 100000, 21000]] },
  { number: 'F2024-0041', date: '2024-12-10', dueDate: null, vat: [['S', '21.00', 50000, 10500], ['S', '9.00', 20000, 1800]] },
  { number: 'F2024-0042', date: '2024-12-20', dueDate: '2025-01-19', vat: [['E', '0.00', 50000, 0]], buyer: { name: 'Blue Lake Inc.', kvk: null, vatId: null, country: 'US' } },
  { ...ublCredit384('C2024-0002', 10000, 2100, 'credit op F2024-0041'), date: '2024-12-15' },
];
const PURCHASES: UblSpec[] = [{ number: 'L-77', date: '2024-12-18', dueDate: '2025-01-17', seller: SUPPLIER, buyer: OWN, vat: [['S', '21', 30000, 6300]] }];
const RENT = { supplierName: 'Pand en Co', invoiceNumber: 'HUUR-12', invoiceDate: '2024-12-01', totalCents: 48400, vatCents: 8400, openCents: 48400 };

describe('start with an opening balance and open invoices', () => {
  let T: Tenant;
  let sales: UploadedInvoice[];
  let purchases: UploadedInvoice[];
  let input: OpeningBalanceInput;
  let result: Awaited<ReturnType<typeof confirmOpeningBalance>>;
  let invoiceId: (number: string) => string;

  beforeAll(async () => {
    T = await company('Beginbalans');
    // An existing customer without KVK number or VAT ID: matched on name as in the XAF import.
    await createContact(T.ctx, { companyName: 'klant zonnebloem bv', addressLine1: 'Zonnelaan 3', postalCode: '3512 BB', city: 'Utrecht', paymentTermDays: 14 });
    sales = await uploadUbl(T.ctx, 'sales', SALES);
    purchases = await uploadUbl(T.ctx, 'purchases', PURCHASES);
    const file = (n: string) => sales.find((f) => f.invoice?.number === n)!;
    input = {
      startYear: 2025,
      balances: await balancesOf(T.ctx, verwacht.openingLines),
      sales: [openSale(file('F2024-0040')), openSale(file('F2024-0041'), 70200), { ...openSale(file('F2024-0042')), vatCodeIds: [await vatCodeId(T.administrationId, 'VGEEN')] }],
      purchases: [openPurchase(purchases[0]!)],
      manualPurchases: [RENT],
    };
  });

  it('reads the files, keeps them unchanged and explains the credit note', async () => {
    expect(sales.map((f) => [f.status, f.invoice?.number, f.invoice?.totalCents])).toEqual([
      ['invoice', 'F2024-0039', 84700], ['invoice', 'F2024-0040', 121000], ['invoice', 'F2024-0041', 82300], ['invoice', 'F2024-0042', 50000], ['credit', 'C2024-0002', -12100],
    ]);
    const credit = sales[4]!;
    expect(credit.documentId).toBeNull();
    expect(credit.message).toMatch(/niet overgenomen.*credit op F2024-0041.*verlaag dan het openstaande bedrag/);
    const { meta, bytes } = await readDocument(T.ctx, sales[1]!.documentId!);
    expect(meta).toMatchObject({ kind: 'ubl_invoice', originalFilename: 'F2024-0040.xml', mimeType: 'application/xml' });
    expect(new TextDecoder().decode(bytes)).toBe(ubl(SALES[1]));
    expect(meta.sha256).toBe(createHash('sha256').update(ubl(SALES[1]!)).digest('hex'));
    // The same file again is the same document.
    expect((await uploadUbl(T.ctx, 'sales', [SALES[1]!]))[0]!.documentId).toBe(sales[1]!.documentId);
  });

  it('suggests a VAT code only when the file leaves no doubt', async () => {
    const id = (c: string) => vatCodeId(T.administrationId, c);
    expect(sales[2]!.invoice!.vat.map((v) => v.suggestedVatCodeId)).toEqual([await id('V21'), await id('V9')]);
    expect(sales[3]!.invoice!.vat.map((v) => v.suggestedVatCodeId)).toEqual([null]);
  });

  it('the preview shows the difference without a document and books nothing', async () => {
    const p = await previewOpeningBalance(T.ctx, input);
    expect(p.problems).toEqual([]);
    expect(p.check).toMatchObject({ differenceCents: 0, debtors: { balanceCents: 266200, documentsCents: 241200, restCents: verwacht.restDebtors }, creditors: { restCents: 0 } });
    expect(p.sales.map((s) => [s.number, s.contactName, s.existingContactName, s.openCents, s.dueDate])).toEqual([
      ['F2024-0040', 'Klant Zonnebloem B.V.', 'klant zonnebloem bv', 121000, '2025-01-01'],
      // Without a due date in the file: the term of the contact.
      ['F2024-0041', 'Klant Zonnebloem B.V.', 'klant zonnebloem bv', 70200, '2024-12-24'],
      ['F2024-0042', 'Blue Lake Inc.', null, 50000, '2025-01-19'],
    ]);
    // 210 + 0 + 123 x 702 / 823 (104,92): only the VAT in what is still open.
    expect(p.warnings.join(' ')).toMatch(/ongeveer EUR 314,92 btw.*kasstelsel/);
    expect(p.warnings.join(' ')).toMatch(/EUR 250,00 op Debiteuren/);
    expect((await listSalesInvoices(T.ctx)).items).toEqual([]);
  });

  it('refuses until the difference is confirmed, and then books everything at once', async () => {
    const e = await refused(confirmOpeningBalance(T.ctx, input));
    expect(messages(e)).toMatch(/EUR 250,00 zonder factuur/);
    expect(await asOwner('select 1 from ledger_imports where administration_id = $1', [T.administrationId])).toMatchObject({ rowCount: 0 });
    expect((await listContacts(T.ctx)).items).toHaveLength(1);

    const key = 'start-1';
    result = await confirmOpeningBalance(T.ctx, { ...input, acceptedRest: { debtorsCents: 25000 }, idempotencyKey: key });
    expect(result).toMatchObject({ startDate: '2025-01-01', salesInvoices: 3, purchaseDocuments: 2, contactsCreated: 3, contactsMatched: 1 });
    expect(await confirmOpeningBalance(T.ctx, { ...input, acceptedRest: { debtorsCents: 25000 }, idempotencyKey: key })).toEqual(result);
    expect((await getAdministration(T.ctx)).bookkeepingStartDate).toBe('2025-01-01');
    expect((await listLedgerImports(T.ctx)).items).toMatchObject([{ format: 'opening_balance', documentId: null, fiscalYear: 2024, periodStart: '2024-01-01', periodEnd: '2024-12-31', entryCount: 0 }]);

    const entries = await asOwner<{ date: string; vat_date: string; source_type: string; n: number }>(
      `select e.date::text, e.vat_date::text, e.source_type, (select count(*)::int from journal_lines l where l.entry_id = e.id and (l.vat_code_id is not null or l.vat_rubric is not null)) as n from journal_entries e where administration_id = $1`,
      [T.administrationId],
    );
    expect(entries.rows).toEqual([{ date: '2025-01-01', vat_date: '2025-01-01', source_type: 'opening_balance', n: 0 }]);
    const invoices = await listSalesInvoices(T.ctx);
    invoiceId = (number) => invoices.items.find((i) => i.number === number)!.id;
  });

  it('opens with the balances that were typed, and with nothing in the result or a VAT return', async () => {
    expect(byCode(await getTrialBalance(T.ctx, { from: '2025-01-01', to: '2025-01-01' }))).toEqual(verwacht.openingLines);
    const sheet = await getBalanceSheet(T.ctx, { date: '2025-01-01' });
    expect(sheet.assetsCents).toBe(sheet.liabilitiesAndEquityCents);
    expect((await getProfitAndLoss(T.ctx, { from: '2025-01-01', to: '2025-12-31' })).resultCents).toBe(0);
    expect(filled(await getVatReport(T.ctx, { from: '2025-01-01', to: '2025-03-31' }))).toEqual({});
  });

  it('keeps number, dates, totals and the VAT per code on the old invoice, with its file', async () => {
    const inv = await getSalesInvoice(T.ctx, invoiceId('F2024-0041'));
    expect(inv).toMatchObject({ number: 'F2024-0041', invoiceDate: '2024-12-10', dueDate: '2024-12-24', subtotalCents: 70000, vatCents: 12300, totalCents: 82300, openCents: 70200, isImported: true, sourceDocumentId: sales[2]!.documentId, lines: [] });
    const snapshot = await asOwner<{ vat_snapshot: { perCode: unknown[] } }>('select vat_snapshot from sales_invoices where id = $1', [inv.id]);
    expect(snapshot.rows[0]!.vat_snapshot.perCode).toMatchObject([{ code: 'V21', baseCents: 50000, vatCents: 10500 }, { code: 'V9', baseCents: 20000, vatCents: 1800 }]);
    const [doc] = (await listPurchaseDocuments(T.ctx)).items.filter((d) => d.invoiceNumber === 'L-77');
    expect(await getPurchaseDocument(T.ctx, doc!.id)).toMatchObject({ documentId: purchases[0]!.documentId, contactName: 'Drukkerij Letter', totalCents: 36300, vatCents: 6300, openCents: 36300, isImported: true });
    expect(messages(await refused(reversePurchaseDocument(T.ctx, { id: doc!.id, date: '2025-02-01' })))).toMatch(/hoort bij de beginbalans/);
  });

  it('is fixed: no second start, no auditfile, nothing before the start, no reversal', async () => {
    expect(messages(await refused(confirmOpeningBalance(T.ctx, { startYear: 2026, balances: input.balances })))).toMatch(/al begonnen met een beginbalans op 1 januari 2025/);
    expect((await getOpeningBalanceSetup(T.ctx)).blocker).toMatch(/al begonnen/);
    const xaf = await uploadLedgerFile(T.ctx, { filename: 'a.xaf', bytes: XAF_40 });
    expect(xaf.blockers.join(' ')).toMatch(/al begonnen met een beginbalans op 1 januari 2025/);
    for (const date of ['2024-12-31', '2023-06-01']) {
      const draft = await createManualEntryDraft(T.ctx, { date, description: 'Te vroeg', lines: [{ ledgerAccountId: await accountId(T.administrationId, '1690'), amountCents: 100 }, { ledgerAccountId: await accountId(T.administrationId, '0500'), amountCents: -100 }] });
      expect((await refused(postManualEntry(T.ctx, { id: draft.id }))).message).toMatch(/ligt voor de beginbalans/);
      await asOwner('delete from manual_entries where id = $1', [draft.id]);
    }
    await refused(reverseJournalEntry(T.ctx, { entryId: result.journalEntryId, date: '2025-02-01' }));
  });

  it('goes on: old invoices paid by bank, the old VAT debt paid, a new invoice', async () => {
    // The bank account comes later, on the ledger account with the opening balance.
    await createBankAccount(T.ctx, { iban: IBAN, name: 'Zakelijk', ledgerAccountId: await accountId(T.administrationId, '1000'), importStartDate: '2025-01-01' });
    const csv = ingCsv(IBAN, [
      { date: '2024-12-30', amountCents: -5000, name: 'Oud' },
      { date: '2025-01-10', amountCents: 121000, name: 'Klant Zonnebloem', description: 'F2024-0040' },
      { date: '2025-01-15', amountCents: -36300, name: 'Drukkerij Letter', description: 'L-77' },
      { date: '2025-01-31', amountCents: -123400, name: 'Belastingdienst' },
    ], 850025);
    await importBankFile(T.ctx, { filename: 'bank.csv', bytes: csv });
    const { items } = await listBankTransactions(T.ctx, {});
    // What came before the start is in the opening balance already.
    expect(items.map((t) => t.bookingDate).sort()).toEqual(['2025-01-10', '2025-01-15', '2025-01-31']);
    const on = (date: string) => items.find((t) => t.bookingDate === date)!.id;
    const l77 = (await listPurchaseDocuments(T.ctx)).items.find((d) => d.invoiceNumber === 'L-77')!;
    await bookBankTransaction(T.ctx, { id: on('2025-01-10'), booking: { type: 'match', items: [{ kind: 'sales_invoice', id: invoiceId('F2024-0040') }] } });
    await bookBankTransaction(T.ctx, { id: on('2025-01-15'), booking: { type: 'match', items: [{ kind: 'purchase_document', id: l77.id }] } });
    await bookBankTransaction(T.ctx, { id: on('2025-01-31'), booking: { type: 'vat_payment' } });
    expect(await getSalesInvoice(T.ctx, invoiceId('F2024-0040'))).toMatchObject({ paid: true, openCents: 0 });

    const contact = await createContact(T.ctx, { companyName: 'Nieuwe klant', addressLine1: 'Kade 2', postalCode: '1011 AA', city: 'Amsterdam' });
    const draft = await createSalesInvoiceDraft(T.ctx, { contactId: contact.id, invoiceDate: '2025-02-03', lines: [{ description: 'Ontwerp', unitPriceCents: 200000, vatCodeId: await vatCodeId(T.administrationId, 'V21'), revenueAccountId: await accountId(T.administrationId, '8000') }] });
    expect((await finalizeSalesInvoice(T.ctx, { id: draft.id })).number).toBe('2025-0001');
  });

  it('a credit note on an old invoice is checked per VAT code and counts in the return of its own date', async () => {
    const line = async (code: string, cents: number) => ({ description: 'Correctie', unitPriceCents: cents, vatCodeId: await vatCodeId(T.administrationId, code), revenueAccountId: await accountId(T.administrationId, '8000') });
    const draft = await createCreditNoteDraft(T.ctx, { invoiceId: invoiceId('F2024-0041'), invoiceDate: '2025-03-05' });
    // The total fits, but at 9% only 200 was invoiced.
    await updateSalesInvoiceDraft(T.ctx, { id: draft.id, lines: [await line('V9', 30000)] });
    expect(messages(await refused(finalizeSalesInvoice(T.ctx, { id: draft.id })))).toMatch(/btw-code V9 wordt meer gecrediteerd/);
    await updateSalesInvoiceDraft(T.ctx, { id: draft.id, lines: [await line('V21', 10000)] });
    const credit = await finalizeSalesInvoice(T.ctx, { id: draft.id });
    expect(credit).toMatchObject({ creditedInvoiceNumber: 'F2024-0041', totalCents: 12100 });
    expect(await getSalesInvoice(T.ctx, invoiceId('F2024-0041'))).toMatchObject({ openCents: 58100 });
    // A second one may not go past what was invoiced at 21% either.
    const second = await createCreditNoteDraft(T.ctx, { invoiceId: invoiceId('F2024-0041'), invoiceDate: '2025-03-06' });
    await updateSalesInvoiceDraft(T.ctx, { id: second.id, lines: [await line('V21', 40001)] });
    expect(messages(await refused(finalizeSalesInvoice(T.ctx, { id: second.id })))).toMatch(/btw-code V21 wordt meer gecrediteerd/);
  });

  it('the first quarter is as worked out by hand', async () => {
    const q = verwacht.q1;
    expect(byCode(await getTrialBalance(T.ctx, { from: '2025-01-01', to: '2025-03-31' }))).toEqual(q.trialBalance);
    const open = await listOpenItems(T.ctx, { date: '2025-03-31' });
    const openOf = (kind: string) => Object.fromEntries(open.items.filter((i) => i.kind === kind).map((i) => [i.number, i.openCents]));
    expect(openOf('sales_invoice')).toEqual(q.openSales);
    expect(openOf('purchase_document')).toEqual(q.openPurchases);
    expect([open.receivables.unallocatedCents, open.payables.unallocatedCents]).toEqual([verwacht.restDebtors, 0]);
    expect((await getProfitAndLoss(T.ctx, { from: '2025-01-01', to: '2025-03-31' })).resultCents).toBe(q.revenue);
    const vat = await getVatReport(T.ctx, { from: '2025-01-01', to: '2025-03-31' });
    expect(filled(vat)).toEqual({ '1a': { baseCents: q.vat.base1a, vatCents: q.vat.vat1a } });
    expect(vat.totalCents).toBe(q.vat.vat1a);
    const sheet = await getBalanceSheet(T.ctx, { date: '2025-03-31' });
    expect(sheet.assetsCents).toBe(sheet.liabilitiesAndEquityCents);
  });

  it('closes the first quarter without the old VAT, and the year', async () => {
    const quarter = await getVatQuarter(T.ctx, { year: 2025, quarter: 1 });
    expect(quarter.vatReturn!.total.exactCents).toBe(39900);
    for (const q of [1, 2, 3, 4]) await closeVatQuarter(T.ctx, { year: 2025, quarter: q });
    const closing = await closeFiscalYear(T.ctx, { year: 2025 });
    expect(closing).toMatchObject({ resultCents: 190000 });
    expect(byCode(await getTrialBalance(T.ctx, { from: '2026-01-01', to: '2026-01-01' }))['0500']).toBe(-verwacht.yearEnd.equity);
  });
});
