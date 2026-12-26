import type { InvoiceView } from '../../src/lib/pdf/invoice-html';

/**
 * Invented invoices as they were stored before an invoice had a language: without language and date notation. The
 * files in tests/fixtures/invoice-html are what the app printed for them then (commit 0e131b5).
 */
const seller: InvoiceView['seller'] = {
  name: 'Fietsenmaker & Zoon "De Ketting"', addressLine1: 'Kanaalweg 1', addressLine2: 'Unit 3', postalCode: '3526 KL', city: 'Utrecht', countryCode: 'NL',
  kvkNumber: '12345678', vatId: 'NL123456789B01', iban: 'NL91ABNA0417164300', email: 'factuur@example.test', phone: '030 123 45 67', invoiceFooter: 'Dank voor de opdracht.\nVragen? Bel <ons>.', logoDocumentId: null,
};
const buyer: InvoiceView['buyer'] = {
  companyName: 'Klant BV', attention: "Sam d'Ancona", addressLine1: 'Marktplein 2', addressLine2: null, postalCode: '2801 AA', city: 'Gouda', countryCode: 'NL', vatId: null, kvkNumber: '87654321',
};
const abroad = (countryCode: string, over: Partial<InvoiceView['buyer']> = {}): InvoiceView['buyer'] => ({ ...buyer, companyName: 'Example Ltd', attention: null, addressLine1: 'Main Street 5', postalCode: '10115', city: 'Example', countryCode, kvkNumber: null, ...over });

const line = (vatCode: string, vatRateBps: number, cents: number, over: Partial<InvoiceView['lines'][number]> = {}): InvoiceView['lines'][number] => ({ description: 'Advieswerk', quantityMilli: 1000, unit: null, unitPriceCents: cents, lineTotalCents: cents, vatRateBps, vatCode, ...over });

const invoice: InvoiceView = {
  kind: 'invoice', status: 'final', number: '2026-0007', invoiceDate: '2026-04-03', deliveryDate: '2026-03-31', dueDate: '2026-04-17', reference: 'PO-<12>', notes: 'Eerste regel\nTweede & laatste', seller, buyer,
  lines: [
    line('V21', 2100, 8000, { description: 'Reparatie\nmet proefrit', quantityMilli: 1500, unit: 'uur', lineTotalCents: 12000 }),
    line('V9', 900, 123456789, { description: 'Boeken' }),
  ],
  vat: {
    perCode: [
      { code: 'V21', name: 'Verkoop 21%', rateBps: 2100, mechanism: 'charged', baseCents: 12000, vatCents: 2520, note: null },
      { code: 'V9', name: 'Verkoop 9%', rateBps: 900, mechanism: 'charged', baseCents: 123456789, vatCents: 11111111, note: null },
    ],
    credited: null,
  },
  subtotalCents: 123468789, vatCents: 11113631, totalCents: 134582420, logoDataUri: 'data:image/png;base64,iVBORw0KGgo=',
};

const oneCode = (code: string, name: string, note: string | null, over: Partial<InvoiceView> = {}): InvoiceView => ({
  ...invoice, notes: null, reference: null, deliveryDate: null, logoDataUri: null, lines: [line(code, 0, 250000)],
  vat: { perCode: [{ code, name, rateBps: 0, mechanism: 'none', baseCents: 250000, vatCents: 0, note }], credited: null },
  subtotalCents: 250000, vatCents: 0, totalCents: 250000, ...over,
});

export const REVERSE_CHARGE = oneCode('VEUD', 'Verkoop diensten EU, btw verlegd', 'Btw verlegd', { buyer: abroad('DE', { vatId: 'DE123456789' }) });

export const STORED_INVOICES: Record<string, InvoiceView> = {
  invoice,
  'credit-note': { ...invoice, kind: 'credit_note', number: '2026-0008', invoiceDate: '2026-04-20', dueDate: '2026-04-20', vat: { ...invoice.vat, credited: { number: '2026-0007', invoiceDate: '2026-04-03' } } },
  'reverse-charge': REVERSE_CHARGE,
  'zero-rate': oneCode('V0', 'Verkoop 0% binnenland', null),
  'own-vat-code': oneCode('EXPORT', 'Export buiten de EU', 'Uitvoer, 0% btw', { buyer: abroad('GB') }),
  'without-vat': oneCode('VGEEN', 'Verkoop zonder btw', null, { seller: { ...seller, vatId: null, iban: null, invoiceFooter: null }, vat: { perCode: [{ code: 'VGEEN', name: 'Verkoop zonder btw', rateBps: 0, mechanism: 'none', baseCents: 250000, vatCents: 0, note: null }], credited: null, withoutVat: true } }),
  'buyer-listed-country': { ...invoice, buyer: abroad('BE', { vatId: 'BE0123456789' }) },
  // Before, only fourteen countries had a name; the others were printed as their code.
  'buyer-other-country': { ...invoice, buyer: abroad('US') },
  draft: { ...invoice, status: 'draft', number: null, dueDate: null },
};
