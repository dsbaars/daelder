import { describe, expect, it } from 'vitest';
import { OWN, ubl, ublCredit384 } from '../../tests/helpers/ubl';
import { STANDARD_VAT_CODES } from './seed-data';
import { type UblParty, UblError, companyMatch, decimalToCents, parseUbl, suggestSalesVatCode, vatCodeRefusal } from './ubl';

const refused = (xml: string | Uint8Array): string => {
  try {
    parseUbl(xml);
  } catch (e) {
    expect(e).toBeInstanceOf(UblError);
    return (e as Error).message;
  }
  throw new Error('parseUbl accepted this file');
};

describe('decimalToCents', () => {
  it('reads decimal strings exactly', () => {
    const cases: [string, number][] = [['0', 0], ['-0.00', 0], ['1', 100], ['1.1', 110], ['1.10', 110], ['1.1000', 110], ['+2.05', 205], ['-19.99', -1999], ['.5', 50], ['1.', 100], ['0.07', 7], ['1234567890.12', 123456789012], ['4.35', 435], ['1.005000', NaN]];
    for (const [s, cents] of cases) {
      if (Number.isNaN(cents)) expect(() => decimalToCents(s), s).toThrow(UblError);
      else expect(decimalToCents(s), s).toBe(cents);
    }
  });

  it('refuses anything else', () => {
    for (const s of ['', '-', '.', '1,00', '1.234,56', '1e3', 'NaN', 'Infinity', '0x10', '1.001', ' 1 2', '99999999999999999999.00', '1'.repeat(5000)]) expect(() => decimalToCents(s), s.slice(0, 30)).toThrow(UblError);
  });
});

describe('parseUbl', () => {
  it('reads an NLCIUS invoice with an embedded PDF', () => {
    const d = parseUbl(ubl({ vat: [['S', '21.00', 10000, 2100], ['S', '9.00', 5000, 450]], buyer: { name: 'Bakker & Zn.', kvk: '87654321', vatId: 'nl 9876.54321 b01', email: 'post@bakker.example' } }));
    expect(d).toMatchObject({ isCredit: false, typeCode: '380', number: 'F2025-0042', issueDate: '2025-12-10', dueDate: '2026-01-09', subtotalCents: 15000, vatCents: 2550, totalCents: 17550, payableCents: 17550, creditsNumber: null });
    expect(d.vat).toEqual([{ category: 'S', rateBps: 2100, baseCents: 10000, vatCents: 2100 }, { category: 'S', rateBps: 900, baseCents: 5000, vatCents: 450 }]);
    expect(d.seller).toMatchObject({ name: 'Voorbeeldstudio', kvkNumber: '12345678', vatId: 'NL001234567B01' });
    expect(d.buyer).toEqual({ name: 'Bakker & Zn.', kvkNumber: '87654321', vatId: 'NL987654321B01', addressLine1: 'Dorpsstraat 1', addressLine2: null, postalCode: '3511 AA', city: 'Utrecht', countryCode: 'NL', email: 'post@bakker.example', phone: null });
  });

  it('reads the same with another prefix for the namespaces, a byte order mark and a time zone on the date', () => {
    const xml = ubl({ date: '2025-12-10+01:00' }).replaceAll('cbc:', 'x:').replaceAll('xmlns:cbc', 'xmlns:x').replace('<Invoice xmlns="', '<ubl:Invoice xmlns:ubl="').replace('</Invoice>', '</ubl:Invoice>');
    expect(parseUbl(new TextEncoder().encode(`\uFEFF${xml}`))).toMatchObject({ number: 'F2025-0042', issueDate: '2025-12-10' });
  });

  it('takes what was paid before off the amount to pay', () => {
    expect(parseUbl(ubl({ totals: { prepaid: 2100 } }))).toMatchObject({ totalCents: 12100, prepaidCents: 2100, payableCents: 10000 });
  });

  it('knows a credit note by its document, its type code or its amounts', () => {
    // An Invoice with code 384 and negative amounts; the reference to itself says nothing.
    expect(parseUbl(ubl(ublCredit384('C2025-0003', 5000, 1050, 'factuur F2025-0042')))).toMatchObject({ isCredit: true, typeCode: '384', totalCents: -6050, creditsNumber: null, orderReference: 'factuur F2025-0042' });
    expect(parseUbl(ubl({ root: 'CreditNote', number: 'C1', billingReference: 'F2025-0042', dueDate: null }))).toMatchObject({ isCredit: true, totalCents: 12100, creditsNumber: 'F2025-0042', dueDate: null });
    expect(parseUbl(ubl({ typeCode: '381' }))).toMatchObject({ isCredit: true });
    expect(parseUbl(ubl({ vat: [['S', '21', -100, -21]] }))).toMatchObject({ isCredit: true, typeCode: '380' });
    // A correction that asks for more is an ordinary invoice.
    expect(parseUbl(ubl({ typeCode: '384' }))).toMatchObject({ isCredit: false });
  });

  it('refuses another currency', () => {
    expect(refused(ubl({ currency: 'USD' }))).toMatch(/USD/);
    expect(refused(ubl().replace('<cbc:PayableAmount currencyID="EUR">', '<cbc:PayableAmount currencyID="GBP">'))).toMatch(/GBP/);
    expect(refused(ubl().replace(/<cbc:DocumentCurrencyCode>.*<\/cbc:DocumentCurrencyCode>/, ''))).toMatch(/DocumentCurrencyCode/);
  });

  it('ignores the VAT total in another accounting currency', () => {
    const other = '<cac:TaxTotal><cbc:TaxAmount currencyID="SEK">240.00</cbc:TaxAmount></cac:TaxTotal>';
    expect(parseUbl(ubl().replace('<cac:LegalMonetaryTotal>', `${other}<cac:LegalMonetaryTotal>`)).vatCents).toBe(2100);
  });

  it('refuses totals that do not add up', () => {
    const wrong: [string, Parameters<typeof ubl>[0]][] = [
      ['lines', { lines: [9999] }],
      ['line total', { totals: { line: 9900 } }],
      ['VAT total', { totals: { tax: 2200, inclusive: 12200 } }],
      ['base of the VAT', { totals: { exclusive: 11000, line: 11000, inclusive: 13100 }, lines: [11000] }],
      ['total including VAT', { totals: { inclusive: 12200 } }],
      ['amount to pay', { totals: { payable: 12000 } }],
      ['rate', { vat: [['S', '21.00', 100000, 9000]] }],
      ['VAT without a rate', { vat: [['E', '0', 10000, 2100]] }],
    ];
    for (const [what, spec] of wrong) expect(refused(ubl(spec)), what).toMatch(/kloppen niet|klopt niet/);
  });

  it('accepts VAT calculated per line, a few cents off', () => {
    expect(parseUbl(ubl({ vat: [['S', '21', 10000, 2103]] })).vatCents).toBe(2103);
  });

  it('takes allowances and charges on the document into account', () => {
    const xml = ubl({ vat: [['S', '21.00', 9000, 1890]], lines: [10000], totals: { line: 10000 } }).replace('<cbc:PayableAmount', '<cbc:AllowanceTotalAmount currencyID="EUR">15.00</cbc:AllowanceTotalAmount><cbc:ChargeTotalAmount currencyID="EUR">5.00</cbc:ChargeTotalAmount><cbc:PayableAmount');
    expect(parseUbl(xml).subtotalCents).toBe(9000);
  });

  it('refuses what is no UBL invoice', () => {
    expect(refused('')).toMatch(/XML/);
    expect(refused('%PDF-1.7')).toMatch(/XML/);
    expect(refused('<Invoice/>')).toMatch(/UBL/);
    expect(refused(ubl().replaceAll('Invoice-2', 'Order-2'))).toMatch(/UBL/);
    expect(refused('<auditfile xmlns="urn:x"/>')).toMatch(/UBL/);
    expect(refused(new Uint8Array([0xff, 0xfe, 0x00, 0xd8]))).toMatch(/tekst/);
    expect(refused(ubl({ number: ' ' }))).toMatch(/factuurnummer/);
    expect(refused(ubl({ number: 'x'.repeat(101) }))).toMatch(/factuurnummer/);
    expect(refused(ubl({ date: '2025-02-30' }))).toMatch(/datum/);
    expect(refused(ubl({ vat: [], lines: [0] }))).toMatch(/btw/);
    expect(refused(ubl({ vat: [['S', null, 10000, 2100]] }))).toMatch(/percentage/);
    expect(refused(ubl({ vat: [['Q', '21', 10000, 2100]] }))).toMatch(/btw-categorie/);
  });

  it('refuses a DTD and an external entity', () => {
    expect(refused(ubl({ prolog: '<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]>', number: '&a;' }).replace('&amp;a;', '&a;'))).toMatch(/DOCTYPE/);
    expect(refused(ubl().replace('F2025-0042', '&a;'))).toMatch(/entiteit/);
  });

  it('refuses a file that is built to keep the server busy, and is quick with a large PDF', () => {
    expect(refused(ubl({ extra: '<a>'.repeat(400_000) }))).toMatch(/ingewikkeld/);
    expect(refused(ubl({ extra: `<a ${Array.from({ length: 200_000 }, (_, i) => `b${i}=""`).join(' ')}/>` }))).toMatch(/ingewikkeld/);
    // Deep, within the limit: no stack that overflows.
    expect(parseUbl(ubl({ extra: '<a>'.repeat(40_000) + '</a>'.repeat(40_000) })).number).toBe('F2025-0042');
    const start = performance.now();
    parseUbl(ubl({ attachment: 'QUJD'.repeat(2_000_000) }));
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

describe('companyMatch', () => {
  const party = (kvkNumber: string | null, vatId: string | null) => ({ kvkNumber, vatId }) as UblParty;
  const own = { kvkNumber: OWN.kvk, vatId: OWN.vatId };
  it('goes by the KVK number, then the VAT ID, and says when neither can be compared', () => {
    expect(companyMatch(party('12345678', null), own)).toBe('match');
    // An old VAT ID of the same sole proprietorship.
    expect(companyMatch(party('12345678', 'NL123456789B01'), own)).toBe('match');
    // The VAT ID of a fiscal unity is shared by several companies.
    expect(companyMatch(party('11111111', 'NL001234567B01'), own)).toBe('other');
    expect(companyMatch(party(null, 'NL001234567B01'), own)).toBe('match');
    expect(companyMatch(party(null, 'NL999999999B01'), own)).toBe('other');
    expect(companyMatch(party(null, null), own)).toBe('unknown');
    expect(companyMatch(party('12345678', 'NL001234567B01'), { kvkNumber: null, vatId: null })).toBe('unknown');
    expect(companyMatch(party('12345678', null), { kvkNumber: null, vatId: 'NL00.1234567.B01' })).toBe('unknown');
    expect(companyMatch(party(null, 'NL001234567B01'), { kvkNumber: null, vatId: 'NL00.1234567.B01' })).toBe('match');
  });
});

describe('VAT codes for a UBL VAT category', () => {
  const codes = STANDARD_VAT_CODES;
  const suggest = (category: string, rateBps: number, country = 'NL') => suggestSalesVatCode({ category, rateBps }, country, codes)?.code ?? null;
  it('suggests a code only where the file leaves no doubt', () => {
    expect(suggest('S', 2100)).toBe('V21');
    expect(suggest('S', 900)).toBe('V9');
    expect(suggest('S', 600)).toBeNull();
    expect(suggest('Z', 0)).toBe('V0');
    expect(suggest('AE', 0)).toBe('VVERL');
    expect(suggest('AE', 0, 'DE')).toBe('VEUD');
    expect(suggest('AE', 0, 'US')).toBeNull();
    for (const c of ['E', 'O', 'G', 'K']) expect(suggest(c, 0, 'US'), c).toBeNull();
  });

  it('accepts only a sales code with the rate of the file', () => {
    const def = (code: string) => codes.find((c) => c.code === code)!;
    expect(vatCodeRefusal({ rateBps: 2100 }, def('V21'))).toBeNull();
    expect(vatCodeRefusal({ rateBps: 2100 }, def('V9'))).toMatch(/21%/);
    expect(vatCodeRefusal({ rateBps: 2100 }, def('I21'))).toMatch(/verkoop/);
    expect(vatCodeRefusal({ rateBps: 0 }, def('V21'))).toMatch(/0%/);
    expect(vatCodeRefusal({ rateBps: 0 }, def('VEUD'))).toBeNull();
    expect(vatCodeRefusal({ rateBps: 0 }, def('VGEEN'))).toBeNull();
  });
});
