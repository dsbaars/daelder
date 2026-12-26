import { type DocumentKind } from './postings';
import { formatDateNl, invoiceDueDate, isIsoDate } from './sales-invoice';

/**
 * Placeholders in the texts of an invoice, such as {maand} (B154). The invoice date decides, never the clock.
 * PLACEHOLDERS is the only list of them: the screens and the MCP descriptions are made from it.
 */

/** What the placeholders are filled in with. */
export interface PlaceholderValues {
  invoiceDate: string;
  dueDate: string | null;
  /** Null for a draft: the number is given when the invoice becomes final. */
  invoiceNumber: string | null;
  customerName: string;
  contactPerson: string | null;
}

const MONTHS = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];

/** A value for a valid date; a form can have an unfinished one. */
const onDate = (date: string | null, value: (year: number, month: number) => string): string | null =>
  date !== null && isIsoDate(date) ? value(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1) : null;

// The year is part of the month and the quarter: "{vorige_maand} {jaar}" would be wrong in January.
const month = (v: PlaceholderValues, shift: number) =>
  onDate(v.invoiceDate, (y, m) => {
    const n = y * 12 + m + shift;
    return `${MONTHS[n % 12]} ${Math.floor(n / 12)}`;
  });
const quarter = (v: PlaceholderValues, shift: number) =>
  onDate(v.invoiceDate, (y, m) => {
    const n = y * 4 + Math.floor(m / 3) + shift;
    return `${(n % 4) + 1}e kwartaal ${Math.floor(n / 4)}`;
  });
const year = (v: PlaceholderValues, shift: number) => onDate(v.invoiceDate, (y) => String(y + shift));
const dateNl = (date: string | null) => onDate(date, () => formatDateNl(date!));

/** Null: there is no value (yet), so the placeholder stays as typed. */
const PLACEHOLDERS = new Map<string, (v: PlaceholderValues) => string | null>([
  ['maand', (v) => month(v, 0)],
  ['vorige_maand', (v) => month(v, -1)],
  ['volgende_maand', (v) => month(v, 1)],
  ['kwartaal', (v) => quarter(v, 0)],
  ['vorig_kwartaal', (v) => quarter(v, -1)],
  ['jaar', (v) => year(v, 0)],
  ['vorig_jaar', (v) => year(v, -1)],
  ['volgend_jaar', (v) => year(v, 1)],
  ['factuurnummer', (v) => v.invoiceNumber],
  ['factuurdatum', (v) => dateNl(v.invoiceDate)],
  ['vervaldatum', (v) => dateNl(v.dueDate)],
  ['klant', (v) => v.customerName],
  ['contactpersoon', (v) => v.contactPerson?.trim() || v.customerName],
]);

export const PLACEHOLDER_NAMES: readonly string[] = [...PLACEHOLDERS.keys()];

/** Anything between braces on one line, so that a typo such as {vorige maand} is noticed too. */
const TOKEN = /\{([^{}\n]+)\}/g;

export interface FilledText {
  text: string;
  /** Names between braces that are not a placeholder; they stay as typed. */
  unknown: string[];
  /** Placeholders without a value yet; they stay as typed. */
  open: string[];
}

/** Fills in a text in one pass, so a filled-in value is never searched for placeholders again. */
export function fillPlaceholders(text: string, values: PlaceholderValues): FilledText {
  const unknown = new Set<string>();
  const open = new Set<string>();
  const filled = text.replace(TOKEN, (typed, name: string) => {
    const placeholder = PLACEHOLDERS.get(name);
    if (!placeholder) {
      unknown.add(name);
      return typed;
    }
    const value = placeholder(values);
    if (value === null) open.add(name);
    return value ?? typed;
  });
  return { text: filled, unknown: [...unknown], open: [...open] };
}

/** The values of a draft: everything but its number. */
export function draftPlaceholderValues(d: { kind: DocumentKind; invoiceDate: string; paymentTermDays: number; customerName: string; contactPerson: string | null }): PlaceholderValues {
  return {
    invoiceDate: d.invoiceDate,
    dueDate: isIsoDate(d.invoiceDate) ? invoiceDueDate(d.kind, d.invoiceDate, d.paymentTermDays) : null,
    invoiceNumber: null,
    customerName: d.customerName,
    contactPerson: d.contactPerson,
  };
}

/** The texts of an invoice that may contain placeholders. */
export interface InvoiceTexts {
  reference: string | null;
  notes: string | null;
  footer: string | null;
  lines: string[];
}

/**
 * Fills in all texts of an invoice. `copied` holds the final reference and line descriptions of the invoice that a
 * credit note credits: a reference or line that is still the same stays the same, also when it contains braces.
 */
export function fillInvoiceTexts(texts: InvoiceTexts, values: PlaceholderValues, copied: readonly string[] = []): { texts: InvoiceTexts; hasPlaceholders: boolean; unknown: string[] } {
  const unknown = new Set<string>();
  let hasPlaceholders = false;
  const fill = (text: string): string => {
    const r = fillPlaceholders(text, values);
    r.unknown.forEach((name) => unknown.add(name));
    hasPlaceholders ||= r.text !== text || r.unknown.length > 0 || r.open.length > 0;
    return r.text;
  };
  const orNull = (text: string | null) => (text === null ? null : fill(text));
  const orCopied = (text: string) => (copied.includes(text) ? text : fill(text));
  const filled = {
    reference: texts.reference === null ? null : orCopied(texts.reference),
    notes: orNull(texts.notes),
    footer: orNull(texts.footer),
    lines: texts.lines.map(orCopied),
  };
  return { texts: filled, hasPlaceholders, unknown: [...unknown] };
}

// ===== Explaining the placeholders =====

/** For a text without an invoice: a product description or the footer in the settings. */
export const EXAMPLE_VALUES: PlaceholderValues = { invoiceDate: '2026-01-15', dueDate: '2026-02-14', invoiceNumber: '2026-0001', customerName: 'Voorbeeld BV', contactPerson: 'J. Jansen' };

export const unknownPlaceholders = (text: string): string[] => fillPlaceholders(text, EXAMPLE_VALUES).unknown;

export function placeholderExamples(values: PlaceholderValues): { name: string; value: string | null }[] {
  return [...PLACEHOLDERS].map(([name, value]) => ({ name, value: value(values) }));
}
