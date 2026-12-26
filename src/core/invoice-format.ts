import { type DateNotation, LANGUAGES, type Language } from './languages';
import { type Cents, formatEuro } from './money';
import { formatQuantity, isIsoDate } from './sales-invoice';

/**
 * Amounts, quantities, rates, dates and countries as printed on an invoice, per language. The digits come from the
 * integer formatters; a language only chooses the separators. Nothing here depends on the clock or the time zone.
 */

/** 123456 -> "EUR 1.234,56" in Dutch, "EUR 1,234.56" in English. */
export function formatAmount(cents: Cents, language: Language): string {
  const { thousands, decimal } = LANGUAGES[language];
  return formatEuro(cents).replace(/[.,]/g, (c) => (c === ',' ? decimal : thousands));
}

/** 1500 -> "1,5" in Dutch, "1.5" in English. */
export function formatQuantityIn(milli: number, language: Language): string {
  return formatQuantity(milli).replace(',', LANGUAGES[language].decimal);
}

/** 550 basis points -> "5,5%" in Dutch. */
export function formatPercentage(bps: number, language: Language): string {
  if (!Number.isSafeInteger(bps) || bps < 0) throw new Error('bps must be a non-negative integer');
  const { decimal, percent } = LANGUAGES[language];
  const fraction = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
  return `${Math.trunc(bps / 100)}${fraction ? decimal + fraction : ''}${percent}`;
}

export function formatInvoiceDate(date: string, language: Language, notation: DateNotation): string {
  if (!isIsoDate(date)) throw new Error(`Not a date: ${date}`);
  if (notation === 'iso') return date;
  const [y, m, d] = date.split('-') as [string, string, string];
  const { locale, numericDate } = LANGUAGES[language];
  if (notation === 'numeric') return numericDate.replace('dd', d).replace('mm', m).replace('yyyy', y);
  const long = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  // Some versions of Intl write other kinds of spaces.
  return long.format(new Date(`${date}T00:00:00Z`)).replace(/\s/g, ' ');
}

/** The name of a country by its ISO 3166-1 code; a code without a name is printed as it is. */
export function formatCountry(code: string, language: Language): string {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  return new Intl.DisplayNames(LANGUAGES[language].locale, { type: 'region' }).of(code) ?? code;
}
