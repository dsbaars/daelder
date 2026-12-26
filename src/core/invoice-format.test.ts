import { afterEach, describe, expect, it } from 'vitest';
import { formatAmount, formatCountry, formatInvoiceDate, formatPercentage, formatQuantityIn } from './invoice-format';
import { DATE_NOTATIONS, DEFAULT_LANGUAGE, LANGUAGES, LANGUAGE_CODES, type Language } from './languages';
import { formatEuro } from './money';
import { formatDateNl, formatQuantity } from './sales-invoice';

describe('languages', () => {
  it('starts with Dutch, the default', () => {
    expect(LANGUAGE_CODES[0]).toBe('nl');
    expect(DEFAULT_LANGUAGE).toBe('nl');
  });

  it.each(LANGUAGE_CODES)('%s has a complete and unambiguous notation', (language) => {
    const l = LANGUAGES[language];
    expect(Intl.DateTimeFormat.supportedLocalesOf(l.locale)).toEqual([l.locale]);
    expect(l.thousands).not.toBe(l.decimal);
    for (const part of ['dd', 'mm', 'yyyy']) expect(l.numericDate.split(part), part).toHaveLength(2);
    expect(DATE_NOTATIONS).toContain(l.defaultDateNotation);
  });
});

describe('amounts', () => {
  it.each<[number, string, string]>([
    [0, 'EUR 0,00', 'EUR 0.00'],
    [5, 'EUR 0,05', 'EUR 0.05'],
    [123456, 'EUR 1.234,56', 'EUR 1,234.56'],
    [-12100, 'EUR -121,00', 'EUR -121.00'],
    [123456789012, 'EUR 1.234.567.890,12', 'EUR 1,234,567,890.12'],
    // Beyond what a float with cents could hold.
    [Number.MAX_SAFE_INTEGER, 'EUR 90.071.992.547.409,91', 'EUR 90,071,992,547,409.91'],
  ])('%d cents', (cents, nl, en) => {
    expect(formatAmount(cents, 'nl')).toBe(nl);
    expect(formatAmount(cents, 'nl')).toBe(formatEuro(cents));
    expect(formatAmount(cents, 'en')).toBe(en);
  });

  it('refuses a fraction of a cent', () => {
    expect(() => formatAmount(1.5, 'en')).toThrow();
  });
});

describe('quantities', () => {
  it.each<[number, string, string]>([[2000, '2', '2'], [1500, '1,5', '1.5'], [-250, '-0,25', '-0.25'], [1234567, '1234,567', '1234.567']])('%d thousandths', (milli, nl, en) => {
    expect(formatQuantityIn(milli, 'nl')).toBe(nl);
    expect(formatQuantityIn(milli, 'nl')).toBe(formatQuantity(milli));
    expect(formatQuantityIn(milli, 'en')).toBe(en);
  });
});

describe('percentages', () => {
  it.each<[number, string, string]>([[2100, '21%', '21%'], [900, '9%', '9%'], [0, '0%', '0%'], [550, '5,5%', '5.5%'], [1225, '12,25%', '12.25%'], [605, '6,05%', '6.05%'], [10000, '100%', '100%']])('%d basis points', (bps, nl, en) => {
    expect(formatPercentage(bps, 'nl')).toBe(nl);
    expect(formatPercentage(bps, 'en')).toBe(en);
  });

  it('writes Dutch the way toLocaleString did, for every rate', () => {
    for (let bps = 0; bps <= 10000; bps++) expect(formatPercentage(bps, 'nl')).toBe(`${(bps / 100).toLocaleString('nl-NL', { maximumFractionDigits: 2 })}%`);
  });

  it('refuses what is not a rate', () => {
    expect(() => formatPercentage(2.5, 'nl')).toThrow();
    expect(() => formatPercentage(-1, 'nl')).toThrow();
  });
});

describe('dates', () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it.each<[Language, string, string, string]>([
    ['nl', '3 april 2026', '03-04-2026', '2026-04-03'],
    ['en', '3 April 2026', '03/04/2026', '2026-04-03'],
  ])('%s', (language, long, numeric, iso) => {
    expect(formatInvoiceDate('2026-04-03', language, 'long')).toBe(long);
    expect(formatInvoiceDate('2026-04-03', language, 'numeric')).toBe(numeric);
    expect(formatInvoiceDate('2026-04-03', language, 'iso')).toBe(iso);
  });

  it('names every month', () => {
    const months = (l: Language) => Array.from({ length: 12 }, (_, i) => formatInvoiceDate(`2026-${String(i + 1).padStart(2, '0')}-01`, l, 'long').split(' ')[1]);
    expect(months('nl')).toEqual(['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december']);
    expect(months('en')).toEqual(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
  });

  it('writes the numeric Dutch date as before', () => {
    for (const d of ['2026-01-31', '2024-02-29', '2000-12-01']) expect(formatInvoiceDate(d, 'nl', 'numeric')).toBe(formatDateNl(d));
  });

  it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Europe/Amsterdam'])('is the same day in %s', (tz) => {
    process.env.TZ = tz;
    expect(formatInvoiceDate('2026-01-01', 'en', 'long')).toBe('1 January 2026');
    expect(formatInvoiceDate('2026-12-31', 'nl', 'long')).toBe('31 december 2026');
  });

  it.each(['2026-02-30', '03-04-2026', ''])('refuses %j', (d) => {
    for (const n of DATE_NOTATIONS) expect(() => formatInvoiceDate(d, 'en', n)).toThrow();
  });
});

describe('countries', () => {
  // The names that were printed before they came from Intl.
  const before = { NL: 'Nederland', BE: 'België', DE: 'Duitsland', FR: 'Frankrijk', LU: 'Luxemburg', AT: 'Oostenrijk', ES: 'Spanje', IT: 'Italië', IE: 'Ierland', DK: 'Denemarken', SE: 'Zweden', PL: 'Polen', PT: 'Portugal', FI: 'Finland' };

  it('keeps the Dutch names', () => {
    expect(Object.fromEntries(Object.keys(before).map((c) => [c, formatCountry(c, 'nl')]))).toEqual(before);
  });

  it('has names in English, and names for other countries', () => {
    expect(['NL', 'PL', 'DE', 'US'].map((c) => formatCountry(c, 'en'))).toEqual(['Netherlands', 'Poland', 'Germany', 'United States']);
    expect(formatCountry('US', 'nl')).toBe('Verenigde Staten');
  });

  it('prints a code that is no country as it is', () => {
    for (const l of LANGUAGE_CODES) expect(formatCountry('XX', l)).toBe('XX');
    expect(formatCountry('nederland', 'en')).toBe('nederland');
  });
});

it('no notation has a character that looks like a space but is not one', () => {
  for (const l of LANGUAGE_CODES) {
    const all = [formatAmount(-123456789, l), formatQuantityIn(1500, l), formatPercentage(2100, l), ...DATE_NOTATIONS.map((n) => formatInvoiceDate('2026-04-03', l, n))].join('|');
    expect(all).toMatch(/^[\x20-\x7e]+$/);
  }
});
