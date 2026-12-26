import { describe, expect, it } from 'vitest';
import { EXAMPLE_VALUES, PLACEHOLDER_NAMES, type PlaceholderValues, draftPlaceholderValues, fillInvoiceTexts, fillPlaceholders, placeholderExamples, unknownPlaceholders } from './invoice-text';

const values = (over: Partial<PlaceholderValues> = {}): PlaceholderValues => ({
  invoiceDate: '2026-01-15',
  dueDate: '2026-02-14',
  invoiceNumber: '2026-0007',
  customerName: 'Klant BV',
  contactPerson: 'A. Voorbeeld',
  ...over,
});
const fill = (text: string, over: Partial<PlaceholderValues> = {}) => fillPlaceholders(text, values(over)).text;

describe('fillPlaceholders', () => {
  it.each([
    ['{maand}', 'januari 2026'],
    ['{vorige_maand}', 'december 2025'],
    ['{volgende_maand}', 'februari 2026'],
    ['{kwartaal}', '1e kwartaal 2026'],
    ['{vorig_kwartaal}', '4e kwartaal 2025'],
    ['{jaar}', '2026'],
    ['{vorig_jaar}', '2025'],
    ['{volgend_jaar}', '2027'],
    ['{factuurnummer}', '2026-0007'],
    ['{factuurdatum}', '15-01-2026'],
    ['{vervaldatum}', '14-02-2026'],
    ['{klant}', 'Klant BV'],
    ['{contactpersoon}', 'A. Voorbeeld'],
  ])('%s on an invoice of 15 January 2026 is %s', (placeholder, expected) => {
    expect(fillPlaceholders(`Hosting ${placeholder}.`, values())).toEqual({ text: `Hosting ${expected}.`, unknown: [], open: [] });
  });

  it('has a test above for every placeholder', () => {
    expect(PLACEHOLDER_NAMES).toHaveLength(13);
  });

  it.each([
    ['2026-01-01', 'december 2025', 'januari 2026', 'februari 2026'],
    ['2026-02-28', 'januari 2026', 'februari 2026', 'maart 2026'],
    ['2026-03-31', 'februari 2026', 'maart 2026', 'april 2026'],
    ['2026-05-31', 'april 2026', 'mei 2026', 'juni 2026'],
    ['2026-07-31', 'juni 2026', 'juli 2026', 'augustus 2026'],
    ['2026-10-31', 'september 2026', 'oktober 2026', 'november 2026'],
    ['2026-12-31', 'november 2026', 'december 2026', 'januari 2027'],
    ['2028-02-29', 'januari 2028', 'februari 2028', 'maart 2028'],
  ])('months around %s', (invoiceDate, previous, current, next) => {
    expect(fill('{vorige_maand} / {maand} / {volgende_maand}', { invoiceDate })).toBe(`${previous} / ${current} / ${next}`);
  });

  it.each([
    ['2026-01-01', '1e kwartaal 2026', '4e kwartaal 2025'],
    ['2026-03-31', '1e kwartaal 2026', '4e kwartaal 2025'],
    ['2026-04-01', '2e kwartaal 2026', '1e kwartaal 2026'],
    ['2026-06-30', '2e kwartaal 2026', '1e kwartaal 2026'],
    ['2026-07-01', '3e kwartaal 2026', '2e kwartaal 2026'],
    ['2026-09-30', '3e kwartaal 2026', '2e kwartaal 2026'],
    ['2026-10-01', '4e kwartaal 2026', '3e kwartaal 2026'],
    ['2026-12-31', '4e kwartaal 2026', '3e kwartaal 2026'],
  ])('quarters on %s', (invoiceDate, current, previous) => {
    expect(fill('{kwartaal} na {vorig_kwartaal}', { invoiceDate })).toBe(`${current} na ${previous}`);
  });

  it('fills in every occurrence, also without anything in between', () => {
    expect(fill('{jaar}{jaar}\n{jaar}')).toBe('20262026\n2026');
  });

  it.each(['', 'Hosting januari', 'Regel 1\nRegel 2', '100% {', 'a } b { c', '{}', '}{', '{\nmaand}', '$& $1 {'])('leaves %j as it is', (text) => {
    expect(fillPlaceholders(text, values())).toEqual({ text, unknown: [], open: [] });
  });

  it('keeps unknown placeholders as typed and names each once', () => {
    const text = '{mand} {maand} {Maand} { maand } {vorige maand} {mand} {jjjj} {constructor} {toString}';
    expect(fillPlaceholders(text, values())).toEqual({
      text: '{mand} januari 2026 {Maand} { maand } {vorige maand} {mand} {jjjj} {constructor} {toString}',
      unknown: ['mand', 'Maand', ' maand ', 'vorige maand', 'jjjj', 'constructor', 'toString'],
      open: [],
    });
  });

  it('stray braces around a placeholder stay', () => {
    expect(fill('{{maand}} {maand}} {a{jaar}')).toBe('{januari 2026} januari 2026} {a2026');
  });

  it('never searches a filled-in value again', () => {
    expect(fillPlaceholders('{klant}: {contactpersoon}', values({ customerName: 'Firma {maand} $& BV', contactPerson: '{klant}' }))).toEqual({ text: 'Firma {maand} $& BV: {klant}', unknown: [], open: [] });
    expect(fill('{{klant}}', { customerName: 'maand' })).toBe('{maand}');
  });

  it.each([null, '', '  '])('without a contact person (%j) it is the name of the customer', (contactPerson) => {
    expect(fill('T.a.v. {contactpersoon}', { contactPerson })).toBe('T.a.v. Klant BV');
  });

  it('a placeholder without a value yet stays as typed and is not unknown', () => {
    expect(fillPlaceholders('{factuurnummer} voor {vervaldatum}, {maand}', values({ invoiceNumber: null, dueDate: null }))).toEqual({
      text: '{factuurnummer} voor {vervaldatum}, januari 2026',
      unknown: [],
      open: ['factuurnummer', 'vervaldatum'],
    });
  });

  it('does not fail on a date that is not finished, as in a form', () => {
    expect(fillPlaceholders('{maand} {factuurdatum} {jaar}', values({ invoiceDate: '' }))).toEqual({ text: '{maand} {factuurdatum} {jaar}', unknown: [], open: ['maand', 'factuurdatum', 'jaar'] });
  });
});

describe('draftPlaceholderValues', () => {
  const draft = { kind: 'invoice', invoiceDate: '2026-12-20', paymentTermDays: 30, customerName: 'Klant BV', contactPerson: null } as const;

  it('counts the due date from the invoice date and has no number', () => {
    expect(draftPlaceholderValues(draft)).toEqual({ invoiceDate: '2026-12-20', dueDate: '2027-01-19', invoiceNumber: null, customerName: 'Klant BV', contactPerson: null });
  });

  it('a credit note is due on its own date, as it is stored', () => {
    expect(draftPlaceholderValues({ ...draft, kind: 'credit_note' }).dueDate).toBe('2026-12-20');
  });

  it.each(['', '2026-02-30', '0002-01-01'])('has no due date without a valid invoice date (%j)', (invoiceDate) => {
    expect(draftPlaceholderValues({ ...draft, invoiceDate }).dueDate).toBeNull();
  });
});

describe('fillInvoiceTexts', () => {
  const texts = { reference: 'PO {jaar}', notes: null, footer: 'Vermeld {factuurnummer}', lines: ['Hosting {maand}', 'Reiskosten', '{mand}'] };

  it('fills in the reference, notes, footer and every line', () => {
    expect(fillInvoiceTexts(texts, values())).toEqual({
      texts: { reference: 'PO 2026', notes: null, footer: 'Vermeld 2026-0007', lines: ['Hosting januari 2026', 'Reiskosten', '{mand}'] },
      hasPlaceholders: true,
      unknown: ['mand'],
    });
  });

  it('says when there is nothing to fill in', () => {
    const plain = { reference: null, notes: 'Dank', footer: null, lines: ['Hosting'] };
    expect(fillInvoiceTexts(plain, values())).toEqual({ texts: plain, hasPlaceholders: false, unknown: [] });
    expect(fillInvoiceTexts({ ...plain, footer: '{factuurnummer}' }, values({ invoiceNumber: null })).hasPlaceholders).toBe(true);
  });

  it('a credit note keeps the texts of the invoice it credits, but not in its own notes and footer', () => {
    const credit = { reference: 'Firma {maand}', notes: 'Firma {maand}', footer: 'Firma {maand}', lines: ['Firma {maand}', 'Correctie {maand}'] };
    expect(fillInvoiceTexts(credit, values(), ['Firma {maand}']).texts).toEqual({
      reference: 'Firma {maand}',
      notes: 'Firma januari 2026',
      footer: 'Firma januari 2026',
      lines: ['Firma {maand}', 'Correctie januari 2026'],
    });
  });
});

describe('explaining the placeholders', () => {
  it('unknownPlaceholders needs no invoice', () => {
    expect(unknownPlaceholders('{maand} {mand} {factuurnummer}')).toEqual(['mand']);
  });

  it('gives an example for every placeholder', () => {
    const examples = placeholderExamples(EXAMPLE_VALUES);
    expect(examples.map((e) => e.name)).toEqual(PLACEHOLDER_NAMES);
    expect(examples.find((e) => e.name === 'vorige_maand')).toEqual({ name: 'vorige_maand', value: 'december 2025' });
    expect(examples.every((e) => e.value !== null)).toBe(true);
    expect(placeholderExamples(values({ invoiceNumber: null })).find((e) => e.name === 'factuurnummer')?.value).toBeNull();
  });
});
