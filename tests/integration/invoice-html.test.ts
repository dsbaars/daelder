import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type DateNotation, LANGUAGE_CODES, type Language } from '../../src/core/languages';
import { type InvoiceView, renderInvoiceHtml } from '../../src/lib/pdf/invoice-html';
import { REVERSE_CHARGE, STORED_INVOICES } from '../helpers/invoice-views';

const FOLDER = path.resolve(import.meta.dirname, '../fixtures/invoice-html');
const printedBefore = (name: string) => readFileSync(path.join(FOLDER, `${name}.html`), 'utf8');
const stored = (name: string) => STORED_INVOICES[name]!;
const inLanguage = (v: InvoiceView, language: Language, dateNotation: DateNotation): InvoiceView => ({ ...v, seller: { ...v.seller, language, dateNotation } });
/** The text of the page as somebody reads it. */
const read = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

describe('a Dutch invoice', () => {
  it('has a stored page for every example', () => {
    expect(readdirSync(FOLDER).sort()).toEqual(Object.keys(STORED_INVOICES).map((n) => `${n}.html`).sort());
  });

  it.each(Object.keys(STORED_INVOICES))('from before the languages is printed exactly as then: %s', (name) => {
    expect(renderInvoiceHtml(stored(name))).toBe(printedBefore(name));
  });

  it.each(Object.keys(STORED_INVOICES).filter((n) => n !== 'buyer-other-country' && n !== 'own-vat-code'))('made now is the same too: %s', (name) => {
    expect(renderInvoiceHtml(inLanguage(stored(name), 'nl', 'numeric'))).toBe(printedBefore(name));
  });

  it('made now names every country', () => {
    const html = renderInvoiceHtml(inLanguage(stored('buyer-other-country'), 'nl', 'numeric'));
    expect(html).toBe(printedBefore('buyer-other-country').replace('<br>US</div>', '<br>Verenigde Staten</div>'));
  });

  it('follows the date notation', () => {
    const t = read(renderInvoiceHtml(inLanguage(stored('credit-note'), 'nl', 'long')));
    expect(t).toContain('Factuurdatum 20 april 2026');
    expect(t).toContain('Creditering van factuur 2026-0007 van 3 april 2026.');
    expect(read(renderInvoiceHtml(inLanguage(stored('invoice'), 'nl', 'iso')))).toContain('Vervaldatum 2026-04-17');
  });
});

describe('an English invoice', () => {
  const english = (name: string) => renderInvoiceHtml(inLanguage(stored(name), 'en', 'long'));

  it('has every fixed text, amount, quantity and date in English, and what the user typed as typed', () => {
    const html = english('invoice');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<title>Invoice 2026-0007</title>');
    const t = read(html);
    for (const expected of [
      'KVK number: 12345678 VAT ID: NL123456789B01 IBAN: NL91ABNA0417164300',
      "Klant BV Attn. Sam d'Ancona Marktplein 2 2801 AA Gouda KVK number: 87654321",
      'Invoice number 2026-0007 Invoice date 3 April 2026 Delivery date 31 March 2026 Due date 17 April 2026 Reference PO-<12>',
      'Description Quantity Unit price VAT Amount excl. VAT',
      'Reparatie met proefrit 1.5 uur EUR 80.00 21% EUR 120.00',
      'Boeken 1 EUR 1,234,567.89 9% EUR 1,234,567.89',
      'Total excl. VAT EUR 1,234,687.89 VAT 21% on EUR 120.00 EUR 25.20 VAT 9% on EUR 1,234,567.89 EUR 111,111.11 Total EUR 1,345,824.20',
      'Eerste regel Tweede & laatste',
      'Please pay EUR 1,345,824.20 by 17 April 2026 to NL91ABNA0417164300 in the name of Fietsenmaker & Zoon "De Ketting", quoting 2026-0007.',
      'Dank voor de opdracht. Vragen? Bel <ons>.',
    ]) expect(t).toContain(expected);
  });

  it('names the credited invoice', () => {
    const t = read(english('credit-note'));
    expect(t).toContain('Credit note number 2026-0008 Credit note date 20 April 2026');
    expect(t).toContain('Credit for invoice 2026-0007 dated 3 April 2026.');
    expect(t).toContain('Total credit EUR -1,345,824.20');
    expect(t).not.toContain('Please pay');
  });

  it('prints "btw verlegd" next to the English term, with both VAT ids', () => {
    const t = read(renderInvoiceHtml(inLanguage(REVERSE_CHARGE, 'en', 'long')));
    expect(t).toContain('10115 Example Germany');
    expect(t).toContain('0% reverse charge');
    expect(t).toContain('Reverse charge (btw verlegd): EUR 2,500.00 excl. VAT EUR 0.00');
    expect(t).toContain('Reverse charge (btw verlegd) Customer VAT ID: DE123456789 Supplier VAT ID: NL123456789B01');
  });

  it('translates the name of a standard VAT code without a text', () => {
    expect(read(english('zero-rate'))).toContain('Domestic sale, 0% VAT: EUR 2,500.00 excl. VAT');
  });

  it('says nothing about VAT without VAT returns', () => {
    const t = read(english('without-vat'));
    expect(t).not.toMatch(/VAT|btw/i);
    expect(t).toContain('Please pay EUR 2,500.00 by 17 April 2026, quoting 2026-0007.');
  });

  it('marks a draft', () => {
    const t = read(english('draft'));
    expect(t).toMatch(/^Invoice draft DRAFT /);
    expect(t).toContain('Invoice number Draft');
  });

  describe('with a VAT code of the user', () => {
    const withCode = (code: string, name: string, note: string | null) => {
      const v = stored('own-vat-code');
      return read(renderInvoiceHtml(inLanguage({ ...v, lines: v.lines.map((l) => ({ ...l, vatCode: code })), vat: { ...v.vat, perCode: v.vat.perCode.map((c) => ({ ...c, code, name, note })) } }, 'en', 'long')));
    };

    it('prints the own text as written, and does not claim a reverse charge', () => {
      const t = withCode('EXPORT', 'Export buiten de EU', 'Uitvoer, 0% btw');
      expect(t).toContain('Uitvoer, 0% btw: EUR 2,500.00 excl. VAT');
      expect(t).not.toMatch(/reverse charge/i);
      expect(t).toContain('United Kingdom');
    });

    it('prints a longer text about a reverse charge as written', () => {
      const t = withCode('BOUW', 'Bouw', 'Btw verlegd (onderaanneming)');
      expect(t).toContain('0% reverse charge');
      expect(t).toContain('Btw verlegd (onderaanneming): EUR 2,500.00 excl. VAT');
    });

    it('translates the standard text on another code', () => {
      expect(withCode('BOUW', 'Bouw', ' btw verlegd ')).toContain('Reverse charge (btw verlegd): EUR 2,500.00');
    });

    it('prints the name of a standard code that was renamed, and of a code that is no VAT code', () => {
      expect(withCode('V0', 'Verkoop boeken 0%', null)).toContain('Verkoop boeken 0%: EUR 2,500.00');
      expect(withCode('constructor', 'Eigen', null)).toContain('Eigen: EUR 2,500.00');
    });
  });
});

it.each(LANGUAGE_CODES)('%s: a text of the user cannot add markup or an ICU argument', (language) => {
  const v = stored('invoice');
  const html = renderInvoiceHtml(inLanguage({ ...v, buyer: { ...v.buyer, attention: '{name} <b>&' }, seller: { ...v.seller, name: "{iban} '<i>" } }, language, 'long'));
  expect(html).toContain('{name} &lt;b&gt;&amp;');
  expect(html).toContain('{iban} &#39;&lt;i&gt;');
});
