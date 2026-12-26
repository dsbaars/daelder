import { type Cents, MoneyError, formatEuro, parseEuro } from '@/core/money';
import type { OpeningBalanceInput, OpeningBalanceSetup, OpeningInvoiceSide, OpeningProblem, UploadedInvoice } from '@/services/opening-balance';

/** What the user has filled in: amounts stay as typed, so nothing is lost when one of them is wrong. */

export type Step = 1 | 2 | 3 | 4;
type ReadInvoice = NonNullable<UploadedInvoice['invoice']>;

export interface InvoiceRow {
  documentId: string;
  filename: string;
  invoice: ReadInvoice;
  include: boolean;
  open: string;
  ownCompanyConfirmed: boolean;
  vatCodeIds: (string | null)[];
}
export interface ManualRow {
  key: number;
  supplierName: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  total: string;
  vat: string;
  open: string;
}
/** A file of which nothing is taken over, with the reason. */
export interface FileNote {
  filename: string;
  status: 'credit' | 'skipped' | 'error';
  message: string;
  number: string | null;
  date: string | null;
}
export interface FlowState {
  step: Step;
  startYear: number;
  amounts: Record<string, { debit: string; credit: string }>;
  sales: InvoiceRow[];
  purchases: InvoiceRow[];
  manual: ManualRow[];
  notes: Record<OpeningInvoiceSide, FileNote[]>;
}

export const plain = (cents: Cents) => formatEuro(cents).replace('EUR ', '');

export function emptyState(startYear: number): FlowState {
  return { step: 1, startYear, amounts: {}, sales: [], purchases: [], manual: [], notes: { sales: [], purchases: [] } };
}

/** Cents of a typed amount; 0 when empty, null when it is no amount. */
export function centsOf(text: string): Cents | null {
  if (!text.trim()) return 0;
  try {
    return parseEuro(text);
  } catch (e) {
    if (e instanceof MoneyError) return null;
    throw e;
  }
}

/** Debit positive; null when one of the two is no amount. */
export function balanceOf(a: { debit: string; credit: string } | undefined): Cents | null {
  const debit = centsOf(a?.debit ?? '');
  const credit = centsOf(a?.credit ?? '');
  return debit === null || credit === null ? null : debit - credit;
}

export const startOf = (s: Pick<FlowState, 'startYear'>) => `${s.startYear}-01-01`;
export const isBlank = (m: ManualRow) => ![m.supplierName, m.invoiceNumber, m.invoiceDate, m.dueDate, m.total, m.vat, m.open].some((v) => v.trim());
/** Nothing typed as open amount means that all of it is open. */
export const manualOpen = (m: ManualRow) => centsOf(m.open.trim() ? m.open : m.total);

/** What is typed for one side, and what is on debtors or creditors in the balance; both positive. */
export function sideTotals(s: FlowState, side: OpeningInvoiceSide, accounts: OpeningBalanceSetup['accounts']): { count: number; documentsCents: Cents; balanceCents: Cents } {
  const role = side === 'sales' ? 'debtors' : 'creditors';
  const sign = side === 'sales' ? 1 : -1;
  const rows = s[side].filter((r) => r.include);
  const manual = side === 'purchases' ? s.manual.filter((m) => !isBlank(m)) : [];
  const amounts = [...rows.map((r) => centsOf(r.open)), ...manual.map(manualOpen)].map((c) => c ?? 0);
  const balance = accounts.filter((a) => a.systemRole === role).reduce((sum, a) => sum + (balanceOf(s.amounts[a.id]) ?? 0), 0);
  return { count: amounts.length, documentsCents: amounts.reduce((a, b) => a + b, 0), balanceCents: balance === 0 ? 0 : sign * balance };
}

/** Adds what was uploaded. The same file twice stays one row, and keeps what was filled in. */
export function addUploaded(s: FlowState, side: OpeningInvoiceSide, files: UploadedInvoice[]): FlowState {
  const rows = [...s[side]];
  const notes = [...s.notes[side]];
  for (const f of files) {
    if (f.status === 'invoice' && f.documentId && f.invoice) {
      if (rows.some((r) => r.documentId === f.documentId)) continue;
      rows.push({
        documentId: f.documentId, filename: f.filename, invoice: f.invoice,
        include: f.invoice.payableCents > 0 && f.invoice.date < startOf(s),
        open: plain(Math.max(f.invoice.payableCents, 0)), ownCompanyConfirmed: false, vatCodeIds: f.invoice.vat.map((v) => v.suggestedVatCodeId),
      });
    } else {
      const note: FileNote = { filename: f.filename, status: f.status === 'invoice' ? 'error' : f.status, message: f.message ?? '', number: f.invoice?.number ?? null, date: f.invoice?.date ?? null };
      if (!notes.some((n) => n.filename === note.filename && n.message === note.message)) notes.push(note);
    }
  }
  rows.sort((a, b) => (a.invoice.date === b.invoice.date ? a.invoice.number.localeCompare(b.invoice.number, 'nl', { numeric: true }) : a.invoice.date < b.invoice.date ? -1 : 1));
  return { ...s, [side]: rows, notes: { ...s.notes, [side]: notes } };
}

/** All sales invoices of the previous software that we saw, also those that are paid: for the numbering. */
export const knownSales = (s: FlowState): { number: string; date: string }[] => [
  ...s.sales.map((r) => ({ number: r.invoice.number, date: r.invoice.date })),
  ...s.notes.sales.flatMap((n) => (n.status === 'credit' && n.number && n.date ? [{ number: n.number, date: n.date }] : [])),
];

export interface Problem extends Omit<OpeningProblem, 'step'> {
  step: Step;
}
const STEP_OF: Record<OpeningProblem['step'], Step> = { start: 1, balance: 1, sales: 2, purchases: 3 };

/** `key` of a typed invoice is its row here, not its place in what was sent. */
export function toProblem(p: OpeningProblem, manual: readonly ManualRow[]): Problem {
  const sent = /^manual:(\d+)$/.exec(p.key ?? '');
  return { step: STEP_OF[p.step], key: sent ? `manual:${manual.filter((m) => !isBlank(m))[Number(sent[1])]?.key}` : p.key, message: p.message };
}

/** The input for the server, or what is not even an amount or a date. */
export function toInput(s: FlowState, accounts: OpeningBalanceSetup['accounts']): { input: OpeningBalanceInput; problems: Problem[] } {
  const problems: Problem[] = [];
  const amount = (step: Step, key: string, what: string, value: Cents | null): Cents => {
    if (value === null) problems.push({ step, key, message: `${what} is geen geldig bedrag. Gebruik bijvoorbeeld 1.234,56.` });
    return value ?? 0;
  };
  const balances = accounts.map((a) => ({ ledgerAccountId: a.id, amountCents: amount(1, a.id, `${a.code} ${a.name}`, balanceOf(s.amounts[a.id])) })).filter((b) => b.amountCents !== 0);
  const rows = (side: OpeningInvoiceSide, step: Step) =>
    s[side].filter((r) => r.include).map((r) => ({
      documentId: r.documentId, openCents: amount(step, r.documentId, `Het openstaande bedrag van factuur ${r.invoice.number}`, centsOf(r.open)), ownCompanyConfirmed: r.ownCompanyConfirmed, vatCodeIds: r.vatCodeIds,
    }));
  const manual = s.manual.filter((m) => !isBlank(m));
  for (const m of manual) {
    if (!m.invoiceDate) problems.push({ step: 3, key: `manual:${m.key}`, message: `Vul de factuurdatum van factuur ${m.invoiceNumber || '(zonder nummer)'} in.` });
  }
  const input: OpeningBalanceInput = {
    startYear: s.startYear,
    balances,
    sales: rows('sales', 2),
    purchases: rows('purchases', 3).map(({ vatCodeIds: _codes, ...r }) => r),
    manualPurchases: manual.map((m) => {
      const key = `manual:${m.key}`;
      const name = m.invoiceNumber || '(zonder nummer)';
      return {
        supplierName: m.supplierName, invoiceNumber: m.invoiceNumber, invoiceDate: m.invoiceDate, dueDate: m.dueDate || null,
        totalCents: amount(3, key, `Het totaal van factuur ${name}`, centsOf(m.total)),
        vatCents: amount(3, key, `De btw van factuur ${name}`, centsOf(m.vat)),
        openCents: amount(3, key, `Het openstaande bedrag van factuur ${name}`, manualOpen(m)),
      };
    }),
  };
  return { input, problems };
}

// ===== Kept in the tab, so a reload or a look at another page loses nothing =====

const VERSION = 1;
const storageKey = (administrationId: string) => `daelder:beginbalans:${administrationId}`;

export function loadState(administrationId: string): FlowState | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(storageKey(administrationId)) ?? 'null') as { version: number; state: FlowState } | null;
    return saved?.version === VERSION ? saved.state : null;
  } catch {
    return null;
  }
}

/** Null forgets it. */
export function saveState(administrationId: string, state: FlowState | null): void {
  try {
    if (state) window.sessionStorage.setItem(storageKey(administrationId), JSON.stringify({ version: VERSION, state }));
    else window.sessionStorage.removeItem(storageKey(administrationId));
  } catch {
    // Storage is full or off: the page itself still has everything.
  }
}
