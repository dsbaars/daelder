import { setImmediate as nextTurn } from 'node:timers/promises';
import { and, eq, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { FIRST_ENTRY_YEAR } from '@/core/journal';
import { MoneyError, assertCents, formatEuro, sumCents } from '@/core/money';
import { type OpeningAccount, OpeningBalanceError, type OpeningCheck, type OpeningItem, buildOpeningLines, checkOpening, openVatCents, openingAccountRefusal } from '@/core/opening-balance';
import { addDays, formatDateNl } from '@/core/sales-invoice';
import { type UblDocument, type UblParty, UblError, companyMatch, parseUbl, suggestSalesVatCode, vatCodeRefusal } from '@/core/ubl';
import { belongsInVatReturn } from '@/core/vat-period';
import { insertJournalEntry } from '@/db/journal-store';
import { administrations, contacts, documents, journalEntries, ledgerImports, purchaseDocuments, salesInvoices } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { getStorage } from '@/lib/storage';
import { ZipError, type ZipFile, openZip } from '@/lib/zip';
import { importedAdvancesWarnings } from './advances';
import { type Ctx, ServiceError, notFound } from './context';
import { storeDocument } from './documents';
import { type Books, OPENING_BALANCE_FORMAT, contactMatcher, loadBooks, normalizeName, sellerSnapshot, text, toDef } from './ledger-import';
import { loadProfile } from './legal-form';
import { todayInNetherlands } from './reports';
import { mutate, parseInput, read, requirePermission } from './run';
import { inUploadTurn, limitUploads } from './upload-limit';
import { loadVatPeriod } from './vat-period';

/**
 * Start without an auditfile (issue #36, B159-B164): the closing balance of the year before is typed over, and the
 * open invoices come from UBL files or, for purchases, are typed. Three steps, like the XAF import: upload (reads the
 * files, stores the good ones unchanged as documents of kind ubl_invoice), preview (every check, nothing booked) and
 * confirm. Confirm books in one transaction one opening entry on 1 January, with the open invoices as imported
 * documents on debtors and creditors. Their revenue, costs and VAT belong to the previous software and are not booked:
 * they never appear in a result or a VAT return. The database guards the same (0023_opening_balance.sql). Not via MCP.
 */

/** Together with the overhead of the form this fits the limit of a server action (next.config.ts). */
export const MAX_UBL_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UBL_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UBL_FILES = 250;
/** For everything in one upload together. */
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;
const MAX_ZIPPED_FILES = 2000;
/** Per side, for one start. */
export const MAX_OPENING_DOCUMENTS = 500;

const uuid = z.uuid();
const idempotencyKey = z.string().min(1).max(200).optional();
const cents = z.number().int().refine((n) => Number.isSafeInteger(n) && Math.abs(n) <= 1e13, 'Het bedrag is te groot.');
const sideSchema = z.enum(['sales', 'purchases']);
export type OpeningInvoiceSide = z.infer<typeof sideSchema>;

// ===== Input =====

export const uploadOpeningInvoicesInput = z
  .object({
    side: sideSchema,
    files: z
      .array(z.object({ filename: z.string().trim().min(1).max(255), bytes: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'Geen bestand.') }).strict())
      .min(1, 'Kies een of meer bestanden.')
      .max(MAX_UBL_FILES, `Kies hoogstens ${MAX_UBL_FILES} bestanden tegelijk.`),
  })
  .strict();

const isoDate = z.iso.date();
const openingInvoiceInput = z
  .object({
    documentId: uuid,
    /** What is still open; the file does not say what was paid since. */
    openCents: cents,
    /** The user saw that the file names no KVK number or VAT ID and says it is ours. */
    ownCompanyConfirmed: z.boolean().default(false),
  })
  .strict();

export const openingBalanceInput = z
  .object({
    /** Bookkeeping starts on 1 January of this year. */
    startYear: z.number().int().min(1900).max(9999),
    /** The balances of 31 December before it; debit positive. */
    balances: z.array(z.object({ ledgerAccountId: uuid, amountCents: cents }).strict()).max(1000),
    sales: z.array(openingInvoiceInput.extend({ vatCodeIds: z.array(uuid.nullable()).max(50) }).strict()).max(MAX_OPENING_DOCUMENTS, `Neem hoogstens ${MAX_OPENING_DOCUMENTS} verkoopfacturen over.`).default([]),
    purchases: z.array(openingInvoiceInput).max(MAX_OPENING_DOCUMENTS, `Neem hoogstens ${MAX_OPENING_DOCUMENTS} inkoopfacturen over.`).default([]),
    manualPurchases: z
      .array(
        z
          .object({
            supplierName: z.string().trim().max(200),
            invoiceNumber: z.string().trim().max(100),
            invoiceDate: isoDate,
            dueDate: isoDate.nullable().default(null),
            totalCents: cents,
            vatCents: cents.default(0),
            openCents: cents,
          })
          .strict(),
      )
      .max(MAX_OPENING_DOCUMENTS)
      .default([]),
    /** What stays on debtors and creditors without an invoice (B53), exactly as the preview showed it. */
    acceptedRest: z.object({ debtorsCents: cents.default(0), creditorsCents: cents.default(0) }).strict().default({ debtorsCents: 0, creditorsCents: 0 }),
  })
  .strict();
export type OpeningBalanceInput = z.input<typeof openingBalanceInput>;
type Data = z.output<typeof openingBalanceInput>;

const confirmInput = openingBalanceInput.extend({ idempotencyKey });

// ===== Output =====

const partySchema = z.object({ name: z.string().nullable(), kvkNumber: z.string().nullable(), vatId: z.string().nullable() });

/** One uploaded file. `credit` and `skipped` are not wrong, but nothing of them is taken over. */
export const uploadedInvoiceSchema = z.object({
  filename: z.string(),
  status: z.enum(['invoice', 'credit', 'skipped', 'error']),
  message: z.string().nullable(),
  documentId: uuid.nullable(),
  invoice: z
    .object({
      number: z.string(),
      date: z.string(),
      dueDate: z.string().nullable(),
      /** The customer of a sales invoice, the supplier of a purchase invoice. */
      counterparty: partySchema.extend({ countryCode: z.string().nullable() }),
      totalCents: z.number().int(),
      vatCents: z.number().int(),
      /** What the file says is still to be paid: the most that can be open. */
      payableCents: z.number().int(),
      vat: z.array(z.object({ category: z.string(), rateBps: z.number().int(), baseCents: z.number().int(), vatCents: z.number().int(), suggestedVatCodeId: uuid.nullable() })),
      /** The company in the file that should be ours has no KVK number or VAT ID to compare. */
      ownCompanyUnknown: z.boolean(),
      ownCompanyName: z.string().nullable(),
      creditsNumber: z.string().nullable(),
      orderReference: z.string().nullable(),
    })
    .nullable(),
});
export type UploadedInvoice = z.infer<typeof uploadedInvoiceSchema>;

export interface OpeningProblem {
  /** Where to show it: the step, and the row in it (a ledger account, a document or `manual:0`). */
  step: 'start' | 'balance' | 'sales' | 'purchases';
  key: string | null;
  message: string;
}

export interface OpeningInvoiceView {
  key: string;
  number: string;
  date: string;
  dueDate: string;
  contactName: string;
  /** The contact it will belong to; null makes a new one. */
  existingContactName: string | null;
  totalCents: number;
  openCents: number;
}

export interface OpeningBalancePreview {
  startDate: string;
  check: OpeningCheck;
  problems: OpeningProblem[];
  warnings: string[];
  sales: OpeningInvoiceView[];
  purchases: OpeningInvoiceView[];
}

export interface OpeningBalanceResult {
  ledgerImportId: string;
  journalEntryId: string;
  startDate: string;
  salesInvoices: number;
  purchaseDocuments: number;
  contactsCreated: number;
  contactsMatched: number;
  warnings: string[];
}

export interface OpeningBalanceSetup {
  /** Why this administration cannot start with an opening balance (any more), whatever the year. */
  blocker: string | null;
  /** The years a start is possible in, newest first. */
  startYears: number[];
  suggestedStartYear: number;
  accounts: { id: string; code: string; name: string; type: 'asset' | 'liability' | 'equity'; systemRole: string | null; bankIban: string | null }[];
  /** Accounts that a trial balance may show and that cannot be used, with where the amount goes. */
  refusedAccounts: string[];
  salesVatCodes: { id: string; code: string; name: string; rateBps: number }[];
  withVat: boolean;
  /** KVK number or VAT ID is filled in, so files can be compared with the company. */
  companyKnown: boolean;
}

// ===== Uploading =====

type Source = { filename: string; read: () => Promise<Uint8Array> };

const isZip = (b: Uint8Array) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5) && (b[3] === 4 || b[3] === 6);
const row = (filename: string, status: UploadedInvoice['status'], message: string | null): UploadedInvoice => ({ filename: filename.slice(-255), status, message, documentId: null, invoice: null });

/** The files to read, with those in a zip, and what is left out with the reason. */
function sourcesOf(files: { filename: string; bytes: Uint8Array }[]): { sources: Source[]; rest: UploadedInvoice[] } {
  const sources: Source[] = [];
  const rest: UploadedInvoice[] = [];
  const limits = { maxFiles: MAX_ZIPPED_FILES, maxFileBytes: MAX_UBL_FILE_BYTES, maxTotalBytes: MAX_UNPACKED_BYTES, maxRatio: 100 };
  const unpacked = { bytes: 0 };
  let zipped = 0;
  for (const f of files) {
    if (!isZip(f.bytes)) {
      sources.push({ filename: f.filename, read: () => Promise.resolve(f.bytes) });
      continue;
    }
    let inside: ZipFile[];
    try {
      inside = openZip(f.bytes, limits, unpacked);
    } catch (e) {
      if (!(e instanceof ZipError)) throw e;
      rest.push(row(f.filename, 'error', e.message));
      continue;
    }
    zipped += inside.length;
    if (zipped > MAX_ZIPPED_FILES) throw new ServiceError('validation', `De zipbestanden hebben samen meer dan ${MAX_ZIPPED_FILES} bestanden. Upload ze in delen.`);
    for (const z of inside) {
      const base = z.name.split('/').at(-1)!;
      // What macOS adds to a zip.
      if (z.name.startsWith('__MACOSX/') || base.startsWith('.')) continue;
      const filename = `${f.filename} / ${z.name}`;
      if (/\.zip$/i.test(base)) rest.push(row(filename, 'error', 'Een zipbestand in een zipbestand wordt niet gelezen.'));
      else if (!/\.(xml|ubl)$/i.test(base)) rest.push(row(filename, 'skipped', 'Geen XML-bestand, overgeslagen.'));
      else sources.push({ filename, read: z.read });
    }
  }
  if (sources.length > MAX_UBL_FILES) throw new ServiceError('validation', `Dit zijn ${sources.length} facturen. Upload er hoogstens ${MAX_UBL_FILES} tegelijk.`);
  return { sources, rest };
}

/** What the file says is still to be paid: the most that can be open. Rounding may put it above the total. */
const mostOpen = (doc: UblDocument): number => Math.min(doc.payableCents, doc.totalCents);

const partiesOf = (s: OpeningInvoiceSide, doc: UblDocument): { own: UblParty; other: UblParty } => (s === 'sales' ? { own: doc.seller, other: doc.buyer } : { own: doc.buyer, other: doc.seller });

type Company = { kvkNumber: string | null; vatId: string | null };

/** Why this file cannot be an open invoice on this side; null when it can. */
function sideRefusal(side: OpeningInvoiceSide, doc: UblDocument, company: Company): string | null {
  const { own, other } = partiesOf(side, doc);
  if (companyMatch(own, company) === 'other') {
    if (companyMatch(other, company) === 'match') return side === 'sales' ? 'Dit is een inkoopfactuur: jouw bedrijf is de klant. Upload hem bij de inkoopfacturen.' : 'Dit is een verkoopfactuur van jouw bedrijf. Upload hem bij de verkoopfacturen.';
    return `Deze factuur is ${side === 'sales' ? 'verstuurd door' : 'gericht aan'} ${own.name ?? 'een ander bedrijf'}, niet ${side === 'sales' ? 'door' : 'aan'} jouw bedrijf: het KVK-nummer of btw-id is anders dan bij Instellingen.`;
  }
  if (!other.name) return `De naam van de ${side === 'sales' ? 'klant' : 'leverancier'} ontbreekt in het bestand.`;
  if (!doc.isCredit && doc.totalCents === 0) return 'Het totaal is EUR 0,00: hier staat niets van open.';
  return null;
}

function creditMessage(side: OpeningInvoiceSide, doc: UblDocument): string {
  const hint = doc.creditsNumber ? ` Het bestand verwijst naar factuur ${doc.creditsNumber}.` : doc.orderReference ? ` In het bestand staat de verwijzing "${doc.orderReference}".` : '';
  return (
    `Creditfactuur ${doc.number} van ${formatEuro(Math.abs(doc.totalCents))} wordt niet overgenomen.${hint} Is hij al verrekend met een factuur die nog openstaat, verlaag dan het openstaande bedrag van die factuur. ` +
    (side === 'sales' ? 'Moet je hem nog terugbetalen, laat het bedrag dan als verschil op Debiteuren staan.' : 'Krijg je het bedrag nog terug, laat het dan als verschil op Crediteuren staan.')
  );
}

/** Reads UBL files, also from a zip, and stores the good ones unchanged. One wrong file does not stop the others. Only before the start. */
export async function uploadOpeningInvoices(ctx: Ctx, input: z.input<typeof uploadOpeningInvoicesInput>): Promise<{ files: UploadedInvoice[] }> {
  const data = parseInput(uploadOpeningInvoicesInput, input);
  if (data.files.reduce((a, f) => a + f.bytes.byteLength, 0) > MAX_UBL_UPLOAD_BYTES) throw new ServiceError('validation', 'De bestanden zijn samen groter dan 20 MB. Upload ze in delen.');
  limitUploads(ctx);
  return inUploadTurn(ctx, async () => {
    await requirePermission(ctx, 'opening_balance.upload');
    const { company, codes } = await read(ctx, async (tx) => {
      const started = await startedBlocker(tx, ctx);
      if (started) throw new ServiceError('conflict', started);
      const vatPeriod = await loadVatPeriod(tx, ctx.administrationId);
      return { company: await loadCompany(tx, ctx), codes: salesCodes(await loadBooks(tx, ctx.administrationId), vatPeriod !== 'none') };
    });
    const { sources, rest } = sourcesOf(data.files);
    const files = await mutate(ctx, { action: 'opening_balance.upload', entityType: 'document', input: { side: data.side, files: data.files.map((f) => f.filename) } }, async (tx) => {
      const out: UploadedInvoice[] = [];
      for (const s of sources) {
        // Reading is quick, but there may be many: let other requests go in between.
        await nextTurn();
        out.push(await storeInvoice(tx, ctx, data.side, s, company, codes));
      }
      const all = [...out, ...rest];
      return { result: all, summary: { side: data.side, stored: out.filter((f) => f.documentId).length, refused: all.filter((f) => f.status === 'error').length } };
    });
    return { files };
  });
}

type SalesCodeRow = Books['codes'][number];
/** The codes an old sales invoice can have. Without VAT returns only those that never reach one. */
const salesCodes = (books: Books, withVat: boolean): SalesCodeRow[] => books.codes.filter((c) => c.direction === 'sales' && !c.archivedAt && (withVat || !belongsInVatReturn(toDef(c))));

async function loadAdministration(tx: Tx, ctx: Ctx) {
  const [adm] = await tx.select().from(administrations).where(eq(administrations.id, ctx.administrationId));
  if (!adm) throw notFound('Administratie');
  return adm;
}
async function loadCompany(tx: Tx, ctx: Ctx): Promise<Company> {
  const adm = await loadAdministration(tx, ctx);
  return { kvkNumber: adm.kvkNumber, vatId: adm.vatId };
}

async function storeInvoice(tx: Tx, ctx: Ctx, side: OpeningInvoiceSide, source: Source, company: Company, codes: SalesCodeRow[]): Promise<UploadedInvoice> {
  let doc: UblDocument;
  let bytes: Uint8Array;
  try {
    bytes = await source.read();
    if (bytes.byteLength > MAX_UBL_FILE_BYTES) return row(source.filename, 'error', 'Het bestand is groter dan 10 MB.');
    doc = parseUbl(bytes);
  } catch (e) {
    if (e instanceof UblError || e instanceof ZipError) return row(source.filename, 'error', e.message.endsWith('.') ? e.message : `${e.message}.`);
    throw e;
  }
  const refusal = sideRefusal(side, doc, company);
  if (refusal) return row(source.filename, 'error', refusal);
  const { own, other } = partiesOf(side, doc);
  const invoice: UploadedInvoice['invoice'] = {
    number: doc.number,
    date: doc.issueDate,
    dueDate: doc.dueDate,
    counterparty: { name: other.name, kvkNumber: other.kvkNumber, vatId: other.vatId, countryCode: other.countryCode },
    totalCents: doc.totalCents,
    vatCents: doc.vatCents,
    payableCents: mostOpen(doc),
    vat: doc.vat.map((v) => ({ ...v, suggestedVatCodeId: side === 'sales' ? suggestedCode(v, doc, codes) : null })),
    ownCompanyUnknown: companyMatch(own, company) === 'unknown',
    ownCompanyName: own.name,
    creditsNumber: doc.creditsNumber,
    orderReference: doc.orderReference,
  };
  // A credit note is only explained, so it is not stored either.
  if (doc.isCredit) return { filename: source.filename.slice(-255), status: 'credit', message: creditMessage(side, doc), documentId: null, invoice };
  if (mostOpen(doc) <= 0) return { filename: source.filename.slice(-255), status: 'skipped', message: `Factuur ${doc.number} is volgens het bestand al helemaal betaald, dus er staat niets van open.`, documentId: null, invoice };
  const stored = await storeDocument(tx, ctx, { kind: 'ubl_invoice', filename: source.filename.split(/ \/ |\//).at(-1)!, mimeType: 'application/xml', bytes });
  if (stored.kind !== 'ubl_invoice') return row(source.filename, 'error', 'Dit bestand is al als ander soort document opgeslagen.');
  return { filename: source.filename.slice(-255), status: 'invoice', message: null, documentId: stored.id, invoice };
}

function suggestedCode(v: UblDocument['vat'][number], doc: UblDocument, codes: SalesCodeRow[]): string | null {
  const found = suggestSalesVatCode(v, doc.buyer.countryCode, codes.map(toDef));
  return found ? codes.find((c) => c.code === found.code)!.id : null;
}

// ===== Setup =====

/** The whole administration cannot start (again). */
async function startedBlocker(tx: Tx, ctx: Ctx): Promise<string | null> {
  const [before] = await tx.select({ fiscalYear: ledgerImports.fiscalYear, format: ledgerImports.format }).from(ledgerImports).where(eq(ledgerImports.administrationId, ctx.administrationId));
  if (!before) return null;
  return before.format === OPENING_BALANCE_FORMAT
    ? `Deze administratie is al begonnen met een beginbalans op 1 januari ${before.fiscalYear + 1}.`
    : `Deze administratie heeft al een beginbalans uit de auditfile van ${before.fiscalYear}.`;
}

/** Why it cannot start on 1 January of this year. */
async function yearBlockers(tx: Tx, ctx: Ctx, year: number): Promise<string[]> {
  const start = `${year}-01-01`;
  const out: string[] = [];
  if (year < FIRST_ENTRY_YEAR) return [`Beginnen kan vanaf ${FIRST_ENTRY_YEAR}.`];
  // The balance of a year that is not over is not final (B76).
  if (start > todayInNetherlands()) return [`Beginnen op 1 januari ${year} kan vanaf die dag: eerder is de balans van ${year - 1} niet definitief.`];
  const [entry] = await tx
    .select({ date: sql<string>`least(${journalEntries.date}, ${journalEntries.vatDate})::text` })
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, ctx.administrationId), or(lt(journalEntries.date, start), lt(journalEntries.vatDate, start))))
    .limit(1);
  if (entry) out.push(`Er staan al boekingen van vóór 1 januari ${year} in deze administratie. Een beginbalans is er voor een administratie waarin daarvoor niets is geboekt.`);
  const locks = await tx.execute<{ start_date: string; end_date: string }>(sql`
    select start_date::text, end_date::text from period_locks
     where administration_id = ${ctx.administrationId} and released_at is null and (end_date >= ${start}::date and (kind = 'full' or start_date <= ${start}::date))
     order by start_date limit 1`);
  for (const l of locks.rows) out.push(`De periode ${formatDateNl(l.start_date)} t/m ${formatDateNl(l.end_date)} is al afgesloten, dus er kan geen beginbalans meer voor worden geboekt.`);
  return out;
}

async function openingAccounts(tx: Tx, ctx: Ctx, books: Books, withVat: boolean) {
  const profile = await loadProfile(tx, ctx.administrationId);
  const accounts = books.accounts.map((a) => ({ ...a, type: a.type as OpeningAccount['type'], systemRole: a.systemRole as OpeningAccount['systemRole'] }));
  const equity = accounts.find((a) => a.systemRole === 'equity');
  if (!equity) throw new ServiceError('validation', 'Kies eerst de rechtsvorm van deze administratie.');
  const equityName = profile.hasPartners ? 'het kapitaal van de vennoten' : `${equity.code} ${equity.name}`;
  return { accounts, refusalOf: (a: OpeningAccount) => openingAccountRefusal(a, { withVat, equityName }) };
}

/** What the screen needs to begin. */
export async function getOpeningBalanceSetup(ctx: Ctx): Promise<OpeningBalanceSetup> {
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    const withVat = (await loadVatPeriod(tx, ctx.administrationId)) !== 'none';
    const adm = await loadAdministration(tx, ctx);
    const { accounts, refusalOf } = await openingAccounts(tx, ctx, books, withVat);
    const banks = await tx.execute<{ ledger_account_id: string; iban: string }>(sql`select ledger_account_id, iban from bank_accounts where administration_id = ${ctx.administrationId}`);
    const ibans = new Map(banks.rows.map((b) => [b.ledger_account_id, b.iban]));
    const active = accounts.filter((a) => !a.archivedAt);
    const thisYear = Number(todayInNetherlands().slice(0, 4));
    const startYears = [0, 1, 2, 3, 4].map((n) => thisYear - n);
    const wanted = Number(adm.bookkeepingStartDate?.slice(0, 4));
    return {
      blocker: await startedBlocker(tx, ctx),
      startYears,
      suggestedStartYear: startYears.includes(wanted) ? wanted : thisYear,
      accounts: active
        .filter((a) => refusalOf(a) === null)
        .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type as 'asset' | 'liability' | 'equity', systemRole: a.systemRole, bankIban: ibans.get(a.id) ?? null })),
      refusedAccounts: active.filter((a) => a.type !== 'revenue' && a.type !== 'expense').flatMap((a) => refusalOf(a) ?? []),
      salesVatCodes: salesCodes(books, withVat).map((c) => ({ id: c.id, code: c.code, name: c.name, rateBps: c.rateBps })),
      withVat,
      companyKnown: adm.kvkNumber !== null || adm.vatId !== null,
    };
  });
}

// ===== Checking =====

/** The files again from storage: what the browser sends about them is only what the user decided. */
async function loadInvoices(ctx: Ctx, ids: readonly string[]): Promise<Map<string, UblDocument>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await read(ctx, (tx) => tx.select({ id: documents.id, kind: documents.kind, storageKey: documents.storageKey }).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), inArray(documents.id, unique))));
  if (rows.length !== unique.length || rows.some((r) => r.kind !== 'ubl_invoice')) throw notFound('Factuurbestand');
  const out = new Map<string, UblDocument>();
  for (let i = 0; i < rows.length; i += 8) {
    const part = await Promise.all(rows.slice(i, i + 8).map(async (r) => ({ id: r.id, bytes: await getStorage().get(r.storageKey) })));
    for (const p of part) {
      await nextTurn();
      out.set(p.id, parseUbl(p.bytes));
    }
  }
  return out;
}

interface Counterparty {
  /** Two invoices with the same key get the same new contact. */
  key: string;
  existing: Books['relations'][number] | null;
  party: UblParty;
}

interface PreparedInvoice {
  key: string;
  documentId: string | null;
  number: string;
  date: string;
  dueDate: string;
  deliveryDate: string | null;
  reference: string | null;
  contact: Counterparty;
  subtotalCents: number;
  vatCents: number;
  totalCents: number;
  openCents: number;
  /** What the file says is still to be paid; of a typed invoice the total. */
  mostOpenCents: number;
  perCode: { code: string; name: string; rateBps: number; mechanism: string; baseCents: number; vatCents: number; note: string | null }[];
}

interface Prepared {
  start: string;
  accounts: OpeningAccount[];
  sales: PreparedInvoice[];
  purchases: PreparedInvoice[];
  items: OpeningItem[];
  check: OpeningCheck;
  problems: OpeningProblem[];
  warnings: string[];
}

const NO_PARTY: UblParty = { name: null, kvkNumber: null, vatId: null, addressLine1: null, addressLine2: null, postalCode: null, city: null, countryCode: null, email: null, phone: null };

/** Every check, for the preview and again inside the transaction of confirm. */
async function prepare(tx: Tx, ctx: Ctx, data: Data, files: Map<string, UblDocument>): Promise<Prepared> {
  const start = `${data.startYear}-01-01`;
  const problems: OpeningProblem[] = [];
  const problem = (step: OpeningProblem['step'], key: string | null, message: string) => problems.push({ step, key, message });
  const started = await startedBlocker(tx, ctx);
  for (const m of started ? [started] : await yearBlockers(tx, ctx, data.startYear)) problem('start', null, m);

  const books = await loadBooks(tx, ctx.administrationId);
  const withVat = (await loadVatPeriod(tx, ctx.administrationId)) !== 'none';
  const adm = await loadAdministration(tx, ctx);
  const { accounts, refusalOf } = await openingAccounts(tx, ctx, books, withVat);
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  const balances = data.balances.filter((b) => b.amountCents !== 0).map((b) => ({ accountId: b.ledgerAccountId, amountCents: b.amountCents }));
  const seen = new Set<string>();
  for (const b of balances) {
    const a = accountById.get(b.accountId);
    if (!a) throw new ServiceError('validation', 'Een grootboekrekening uit de beginbalans bestaat niet in deze administratie.');
    const refusal = a.archivedAt ? `${a.code} ${a.name} is gearchiveerd.` : refusalOf(a);
    if (refusal) problem('balance', a.id, refusal);
    if (seen.has(a.id)) problem('balance', a.id, `${a.code} ${a.name} staat twee keer in de beginbalans.`);
    seen.add(a.id);
  }
  if (balances.length === 0) problem('balance', null, 'Vul de beginbalans in.');

  const match = contactMatcher(books.relations);
  const counterparty = (party: UblParty): Counterparty => {
    const existing = match({ id: null, name: party.name ?? '', vatId: party.vatId, kvkNumber: party.kvkNumber }) ?? null;
    const key = existing ? `id:${existing.id}` : party.vatId ? `vat:${party.vatId}` : party.kvkNumber ? `kvk:${party.kvkNumber}` : `name:${normalizeName(party.name ?? '') || party.name}`;
    return { key, existing, party };
  };
  const dueDate = (doc: { issueDate: string; dueDate: string | null }, c: Counterparty) => doc.dueDate ?? addDays(doc.issueDate, c.existing?.paymentTermDays ?? adm.defaultPaymentTermDays);
  const checkInvoice = (step: 'sales' | 'purchases', p: PreparedInvoice) => {
    if (p.date >= start) problem(step, p.key, `Factuur ${p.number} is van ${formatDateNl(p.date)}. Alleen facturen van vóór de start horen bij de beginbalans; boek deze daarna in Daelder.`);
    if (p.openCents <= 0 || p.openCents > p.mostOpenCents) {
      const paid = p.mostOpenCents < p.totalCents ? ` Volgens het bestand is van het totaal van ${formatEuro(p.totalCents)} de rest al betaald.` : '';
      problem(step, p.key, `Het openstaande bedrag van factuur ${p.number} is meer dan EUR 0,00 en hoogstens ${formatEuro(p.mostOpenCents)}.${paid}`);
    }
  };
  /** The file as an open item, or null with the problem noted. */
  const fromFile = (side: OpeningInvoiceSide, i: Data['purchases'][number]): { doc: UblDocument; prepared: PreparedInvoice } | null => {
    const doc = files.get(i.documentId)!;
    const { own, other } = partiesOf(side, doc);
    const refusal = doc.isCredit ? creditMessage(side, doc) : sideRefusal(side, doc, adm);
    if (refusal) {
      problem(side, i.documentId, `Factuur ${doc.number}: ${refusal}`);
      return null;
    }
    if (companyMatch(own, adm) === 'unknown' && !i.ownCompanyConfirmed) {
      problem(side, i.documentId, `Bij factuur ${doc.number} is niet te zien of die ${side === 'sales' ? 'van' : 'aan'} jouw bedrijf is: een KVK-nummer of btw-id om te vergelijken ontbreekt. Bevestig dat bij de factuur.`);
    }
    const contact = counterparty(other);
    return {
      doc,
      prepared: {
        key: i.documentId, documentId: i.documentId, number: doc.number, date: doc.issueDate, dueDate: dueDate(doc, contact), deliveryDate: doc.deliveryDate, reference: doc.orderReference, contact,
        subtotalCents: doc.subtotalCents, vatCents: doc.vatCents, totalCents: doc.totalCents, openCents: i.openCents, mostOpenCents: mostOpen(doc), perCode: [],
      },
    };
  };

  // Sales: with a VAT code per VAT group of the file, so a later credit note is checked per code (B77, B162).
  const codes = new Map(salesCodes(books, withVat).map((c) => [c.id, c]));
  const usedNumbers = new Set((await tx.select({ number: salesInvoices.number }).from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.status, 'final')))).map((r) => r.number));
  const sales: PreparedInvoice[] = [];
  const salesNumbers = new Set<string>();
  for (const i of data.sales) {
    const found = fromFile('sales', i);
    if (!found) continue;
    const { doc, prepared: p } = found;
    if (usedNumbers.has(p.number)) problem('sales', p.key, `Factuur ${p.number} staat al in Daelder.`);
    else if (salesNumbers.has(p.number)) problem('sales', p.key, `Factuurnummer ${p.number} komt twee keer voor. Laat er een weg.`);
    salesNumbers.add(p.number);
    if (!withVat && p.vatCents !== 0) problem('sales', p.key, `Op factuur ${p.number} staat btw, en deze administratie doet geen btw-aangifte. Zo'n factuur kan Daelder hier niet overnemen.`);
    else {
      doc.vat.forEach((v, n) => {
        const code = codes.get(i.vatCodeIds[n] ?? '');
        const refusal = code ? vatCodeRefusal(v, toDef(code)) : `Kies de btw-code voor ${formatEuro(v.baseCents)} tegen ${v.rateBps / 100}%.`;
        if (refusal) problem('sales', p.key, `Factuur ${p.number}: ${refusal}`);
        else if (code) p.perCode.push({ code: code.code, name: code.name, rateBps: code.rateBps, mechanism: code.mechanism, baseCents: v.baseCents, vatCents: v.vatCents, note: code.invoiceNote });
      });
    }
    checkInvoice('sales', p);
    sales.push(p);
  }

  const purchases: PreparedInvoice[] = [];
  for (const i of data.purchases) {
    const found = fromFile('purchases', i);
    if (found) purchases.push(found.prepared);
  }
  data.manualPurchases.forEach((m, n) => {
    const key = `manual:${n}`;
    if (!m.supplierName || !m.invoiceNumber) {
      problem('purchases', key, 'Vul de leverancier en het factuurnummer in.');
      return;
    }
    if (m.vatCents < 0 || m.vatCents > m.totalCents) problem('purchases', key, `De btw van factuur ${m.invoiceNumber} is hoogstens het totaal.`);
    const contact = counterparty({ ...NO_PARTY, name: m.supplierName });
    purchases.push({
      key, documentId: null, number: m.invoiceNumber, date: m.invoiceDate, dueDate: dueDate({ issueDate: m.invoiceDate, dueDate: m.dueDate }, contact), deliveryDate: null, reference: null, contact,
      subtotalCents: sumCents([m.totalCents, -m.vatCents]), vatCents: m.vatCents, totalCents: m.totalCents, openCents: m.openCents, mostOpenCents: m.totalCents, perCode: [],
    });
  });
  const booked = await tx
    .select({ contactId: purchaseDocuments.contactId, number: purchaseDocuments.invoiceNumber, documentId: purchaseDocuments.documentId })
    .from(purchaseDocuments)
    .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), ne(purchaseDocuments.status, 'reversed')));
  const purchaseKey = (contact: string, number: string) => `${contact}|${number.trim().toLowerCase()}`;
  const known = new Set(booked.map((b) => purchaseKey(`id:${b.contactId}`, b.number ?? '')));
  const given = new Set<string>();
  for (const p of purchases) {
    const k = purchaseKey(p.contact.key, p.number);
    if (known.has(k) || booked.some((b) => b.documentId !== null && b.documentId === p.documentId)) problem('purchases', p.key, `Factuur ${p.number} van ${p.contact.party.name} staat al in Daelder.`);
    else if (given.has(k)) problem('purchases', p.key, `Factuur ${p.number} van ${p.contact.party.name} komt twee keer voor. Laat er een weg.`);
    given.add(k);
    checkInvoice('purchases', p);
    // Without VAT returns the VAT is part of the costs (B111).
    if (!withVat) Object.assign(p, { subtotalCents: p.totalCents, vatCents: 0 });
  }

  const item = (side: OpeningItem['side']) => (p: PreparedInvoice): OpeningItem => ({ ref: `${side}:${p.key}`, side, description: `Factuur ${p.number} ${p.contact.party.name}`.slice(0, 500), totalCents: p.totalCents, openCents: p.openCents });
  const items = [...sales.map(item('debtors')), ...purchases.map(item('creditors'))];
  const check = checkOpening(balances, accounts, items);
  if (check.differenceCents !== 0) problem('balance', null, `De beginbalans is niet in evenwicht: debet is ${formatEuro(check.debitCents)} en credit ${formatEuro(check.creditCents)}, een verschil van ${formatEuro(Math.abs(check.differenceCents))}.`);

  const warnings: string[] = [];
  // Under the cash accounting scheme this VAT still has to be declared, and Daelder does not know (B164).
  const oldVat = sumCents(sales.map(openVatCents));
  if (oldVat !== 0) {
    warnings.push(
      `In het openstaande bedrag van de verkoopfacturen zit ongeveer ${formatEuro(oldVat)} btw. Daelder gaat ervan uit dat je die al op de factuurdatum hebt aangegeven (factuurstelsel) en neemt die niet op in je aangiftes. Gebruikte je tot nu toe het kasstelsel, dan is die btw nog niet aangegeven: je doet dat zelf, in het tijdvak waarin de klant betaalt. Daelder ondersteunt het kasstelsel niet en rekent dit niet voor je uit.`,
    );
  }
  for (const [side, name] of [['debtors', 'Debiteuren'], ['creditors', 'Crediteuren']] as const) {
    const rest = check[side].restCents;
    if (rest !== 0) warnings.push(`${formatEuro(Math.abs(rest))} op ${name} (${rest > 0 ? 'debet' : 'credit'}) hoort bij geen factuur; het blijft zonder factuur op ${name} staan.`);
  }
  if (balances.some((b) => accountById.get(b.accountId)?.systemRole === 'advances_payable')) warnings.push('Het saldo op de rekening voor voorgeschoten bedragen heeft nog geen persoon. Verdeel het na de start met een memoriaal over de personen.');
  return { start, accounts, sales, purchases, items, check, problems, warnings };
}

function toView(p: PreparedInvoice): OpeningInvoiceView {
  return { key: p.key, number: p.number, date: p.date, dueDate: p.dueDate, contactName: p.contact.party.name ?? '', existingContactName: p.contact.existing?.companyName ?? null, totalCents: p.totalCents, openCents: p.openCents };
}

const documentIds = (data: Data) => [...data.sales, ...data.purchases].map((d) => d.documentId);

/** Everything that would be booked, and everything that is still wrong. Books nothing. */
export async function previewOpeningBalance(ctx: Ctx, input: OpeningBalanceInput): Promise<OpeningBalancePreview> {
  const data = parseInput(openingBalanceInput, input);
  await requirePermission(ctx, 'opening_balance.confirm');
  const files = await loadInvoices(ctx, documentIds(data));
  return read(ctx, async (tx) => {
    const p = await prepare(tx, ctx, data, files);
    return { startDate: p.start, check: p.check, problems: p.problems, warnings: p.warnings, sales: p.sales.map(toView), purchases: p.purchases.map(toView) };
  });
}

// ===== Confirming =====

/** One new contact per counterparty that is not known yet; returns the contact id by counterparty key. */
async function createContacts(tx: Tx, ctx: Ctx, sales: PreparedInvoice[], purchases: PreparedInvoice[]) {
  const ids = new Map<string, string>();
  let created = 0;
  let matched = 0;
  const customers = new Set(sales.map((s) => s.contact.key));
  const suppliers = new Set(purchases.map((s) => s.contact.key));
  for (const { contact } of [...sales, ...purchases]) {
    if (ids.has(contact.key)) continue;
    if (contact.existing) {
      ids.set(contact.key, contact.existing.id);
      matched++;
      continue;
    }
    const p = contact.party;
    const [created_] = await tx
      .insert(contacts)
      .values({
        administrationId: ctx.administrationId,
        isCustomer: customers.has(contact.key),
        isSupplier: suppliers.has(contact.key),
        companyName: text(p.name, 200)!,
        addressLine1: text(p.addressLine1, 200),
        addressLine2: text(p.addressLine2, 200),
        postalCode: text(p.postalCode, 20),
        city: text(p.city, 100),
        countryCode: p.countryCode ?? 'NL',
        email: p.email && z.email().safeParse(p.email).success ? p.email : null,
        phone: text(p.phone, 40),
        kvkNumber: p.kvkNumber,
        vatId: p.vatId && /^[A-Z]{2}[0-9A-Z+*]{2,13}$/.test(p.vatId) ? p.vatId : null,
      })
      .returning({ id: contacts.id });
    ids.set(contact.key, created_!.id);
    created++;
  }
  return { ids, created, matched };
}

/** Books the opening balance with its open invoices: everything, or nothing. */
export async function confirmOpeningBalance(ctx: Ctx, input: z.input<typeof confirmInput>): Promise<OpeningBalanceResult> {
  const { idempotencyKey: key, ...data } = parseInput(confirmInput, input);
  await requirePermission(ctx, 'opening_balance.confirm');
  limitUploads(ctx);
  // Reading hundreds of files takes a moment; they never change, so it is done before the period is locked.
  const files = await inUploadTurn(ctx, () => loadInvoices(ctx, documentIds(data)));
  return mutate(ctx, { action: 'opening_balance.confirm', entityType: 'ledger_import', input: data, idempotencyKey: key }, async (tx) => {
    // Exclusive period guard first, as closing does, so no booking runs during the start.
    await tx.execute(sql`select app.lock_periods_for_closing()`);
    const p = await prepare(tx, ctx, data, files);
    if (p.problems.length === 0) {
      for (const [side, name] of [['debtors', 'Debiteuren'], ['creditors', 'Crediteuren']] as const) {
        if (p.check[side].restCents !== data.acceptedRest[`${side}Cents`]) {
          p.problems.push({ step: 'start', key: null, message: `Op ${name} staat ${formatEuro(Math.abs(p.check[side].restCents))} zonder factuur. Bevestig dat eerst, of pas de facturen aan.` });
        }
      }
    }
    if (p.problems.length > 0) throw new ServiceError(p.problems.some((x) => x.step === 'start') ? 'conflict' : 'validation', 'De beginbalans kan nog niet worden geboekt.', p.problems.map((x) => ({ code: x.step, message: x.message })));

    const adm = await loadAdministration(tx, ctx);
    const people = await createContacts(tx, ctx, p.sales, p.purchases);
    // The database ties the entry and the documents to the transaction that inserted this row (created_xact and xmin),
    // so never in a nested transaction, as with the XAF import.
    const [start] = await tx
      .insert(ledgerImports)
      .values({
        administrationId: ctx.administrationId, documentId: null, format: OPENING_BALANCE_FORMAT, fiscalYear: data.startYear - 1, periodStart: `${data.startYear - 1}-01-01`, periodEnd: `${data.startYear - 1}-12-31`,
        accountMapping: {}, vatCodeMapping: {}, entryCount: 0, createdByUserId: ctx.userId, createdVia: ctx.source,
      })
      .returning({ id: ledgerImports.id });
    const ledgerImportId = start!.id;

    const refs = new Map<string, { salesInvoiceId?: string; purchaseDocumentId?: string; contactId: string }>();
    const notes = `Openstaand bij de start in Daelder op ${formatDateNl(p.start)}`;
    for (const s of p.sales) {
      const contactId = people.ids.get(s.contact.key)!;
      const b = s.contact.party;
      const [r] = await tx
        .insert(salesInvoices)
        .values({
          administrationId: ctx.administrationId, kind: 'invoice', status: 'final', number: s.number, contactId, invoiceDate: s.date, deliveryDate: s.deliveryDate, dueDate: s.dueDate, reference: s.reference, notes,
          subtotalCents: s.subtotalCents, vatCents: s.vatCents, totalCents: s.totalCents,
          sellerSnapshot: sellerSnapshot(adm),
          // As on the invoice itself, not as the contact is now.
          buyerSnapshot: { companyName: b.name, attention: null, addressLine1: b.addressLine1, addressLine2: b.addressLine2, postalCode: b.postalCode, city: b.city, countryCode: b.countryCode ?? 'NL', vatId: b.vatId, kvkNumber: b.kvkNumber },
          vatSnapshot: { perCode: s.perCode, credited: null },
          isImported: true, ledgerImportId, sourceDocumentId: s.documentId, finalizedAt: new Date(), finalizedByUserId: ctx.userId,
        })
        .returning({ id: salesInvoices.id });
      refs.set(`debtors:${s.key}`, { salesInvoiceId: r!.id, contactId });
    }
    for (const d of p.purchases) {
      const contactId = people.ids.get(d.contact.key)!;
      const [r] = await tx
        .insert(purchaseDocuments)
        .values({
          administrationId: ctx.administrationId, status: 'booked', documentId: d.documentId, contactId, invoiceNumber: d.number, invoiceDate: d.date, deliveryDate: d.deliveryDate, dueDate: d.dueDate, description: notes, currency: 'EUR',
          subtotalCents: d.subtotalCents, vatCents: d.vatCents, totalCents: d.totalCents, isImported: true, ledgerImportId, bookedAt: new Date(), bookedByUserId: ctx.userId,
        })
        .returning({ id: purchaseDocuments.id });
      refs.set(`creditors:${d.key}`, { purchaseDocumentId: r!.id, contactId });
    }

    let entry: { id: string };
    try {
      const lines = buildOpeningLines(data.balances.map((b) => ({ accountId: b.ledgerAccountId, amountCents: b.amountCents })), p.accounts, p.items);
      entry = await insertJournalEntry(tx, ctx.administrationId, {
        date: p.start,
        vatDate: p.start,
        description: `Beginbalans per ${formatDateNl(p.start)}`,
        sourceType: 'opening_balance',
        ledgerImportId,
        createdByUserId: ctx.userId,
        createdVia: ctx.source,
        lines: lines.map((l) => {
          assertCents(l.amountCents);
          const ref = l.ref ? refs.get(l.ref)! : undefined;
          return { ledgerAccountId: l.accountId, amountCents: l.amountCents, description: l.description, contactId: ref?.contactId ?? null, salesInvoiceId: ref?.salesInvoiceId ?? null, purchaseDocumentId: ref?.purchaseDocumentId ?? null };
        }),
      });
    } catch (e) {
      if (e instanceof OpeningBalanceError || e instanceof MoneyError) throw new ServiceError('validation', e.message);
      throw e;
    }

    // Bank files skip what came before; reports and closing begin here.
    if (adm.bookkeepingStartDate !== p.start) await tx.update(administrations).set({ bookkeepingStartDate: p.start }).where(eq(administrations.id, ctx.administrationId));

    const result: OpeningBalanceResult = {
      ledgerImportId,
      journalEntryId: entry.id,
      startDate: p.start,
      salesInvoices: p.sales.length,
      purchaseDocuments: p.purchases.length,
      contactsCreated: people.created,
      contactsMatched: people.matched,
      warnings: [...p.warnings.filter((w) => !w.startsWith('Het saldo op de rekening voor voorgeschoten')), ...(await importedAdvancesWarnings(tx, ctx.administrationId))],
    };
    return { result, entityId: ledgerImportId, summary: { startDate: p.start, salesInvoices: result.salesInvoices, purchaseDocuments: result.purchaseDocuments, contactsCreated: people.created } };
  });
}
