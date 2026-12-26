import '../helpers/storage';
import { extractText } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { getAdministration, updateAdministration } from '../../src/services/administration';
import { updateContact } from '../../src/services/contacts';
import { ServiceError } from '../../src/services/context';
import { createProduct, getProduct } from '../../src/services/products';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getInvoiceNumbering, getSalesInvoice, getSalesInvoicePdf, listSalesInvoices, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { importAuditfile } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// Placeholders in the texts of an invoice (B154): filled in for good when it becomes final, never when it is read.

let T: Awaited<ReturnType<typeof createTenant>>;
let customer: string;
let revenue: string;

const FOOTER = 'Factuur {factuurnummer}, te betalen voor {vervaldatum}. {onbekend}';

beforeAll(async () => {
  T = await createTenant('Factuurteksten BV');
  await completeSeller(T.ctx);
  await updateAdministration(T.ctx, { invoiceFooter: FOOTER });
  customer = (await dutchCustomer(T.ctx, { companyName: 'Hosting Klant BV', attention: 'A. Voorbeeld', paymentTermDays: 30 })).id;
  revenue = await accountId(T.administrationId, '8000');
});
afterAll(async () => {
  await closePdfBrowser();
});

const line = (description: string) => ({ description, unitPriceCents: 1000 });
const pdfText = async (id: string) => (await extractText(new Uint8Array((await getSalesInvoicePdf(T.ctx, id)).bytes), { mergePages: true })).text.replace(/\s+/g, ' ');
const storedFooter = async (id: string) => (await asOwner<{ footer: string | null }>(`select seller_snapshot->>'invoiceFooter' as footer from sales_invoices where id = $1`, [id])).rows[0]?.footer;

describe('a draft', () => {
  it('keeps the placeholders and shows what they become, following the invoice date', async () => {
    const d = await createSalesInvoiceDraft(T.ctx, {
      contactId: customer,
      invoiceDate: '2026-12-20',
      reference: 'PO {jaar}',
      notes: '{contactpersoon} van {klant}',
      lines: [line('Hosting {volgende_maand}'), line('Domein {mand}'), line('Reiskosten')],
    });
    expect(d).toMatchObject({ reference: 'PO {jaar}', notes: '{contactpersoon} van {klant}' });
    expect(d.lines.map((l) => l.description)).toEqual(['Hosting {volgende_maand}', 'Domein {mand}', 'Reiskosten']);
    expect(d.filledTexts).toEqual({
      reference: 'PO 2026',
      notes: 'A. Voorbeeld van Hosting Klant BV',
      // The number does not exist yet.
      footer: 'Factuur {factuurnummer}, te betalen voor 19-01-2027. {onbekend}',
      lines: ['Hosting januari 2027', 'Domein {mand}', 'Reiskosten'],
      unknownPlaceholders: ['onbekend', 'mand'],
    });

    const later = await updateSalesInvoiceDraft(T.ctx, { id: d.id, invoiceDate: '2027-01-05' });
    expect(later.lines[0]?.description).toBe('Hosting {volgende_maand}');
    expect(later.filledTexts).toMatchObject({ reference: 'PO 2027', lines: ['Hosting februari 2027', 'Domein {mand}', 'Reiskosten'] });

    const preview = await pdfText(d.id);
    for (const expected of ['Hosting februari 2027', 'Domein {mand}', 'Referentie PO 2027', 'A. Voorbeeld van Hosting Klant BV', 'Factuur {factuurnummer}, te betalen voor 04-02-2027.']) expect(preview, expected).toContain(expected);
    // The preview changes nothing.
    expect((await getSalesInvoice(T.ctx, d.id)).lines[0]?.description).toBe('Hosting {volgende_maand}');
  });

  it('without placeholders has no filled-in texts', async () => {
    const U = await createTenant('Zonder variabelen BV');
    const d = await createSalesInvoiceDraft(U.ctx, { contactId: (await dutchCustomer(U.ctx)).id, lines: [line('Hosting { 100%')] });
    expect(d).not.toHaveProperty('filledTexts');
  });

  it('gets the description of a product as typed, and its name when there is none', async () => {
    const product = { unitPriceCents: 1500, vatCodeId: await vatCodeId(T.administrationId, 'V21'), revenueAccountId: revenue };
    const hosting = await createProduct(T.ctx, { ...product, name: 'Hosting', description: 'Hosting {maand}' });
    const domain = await createProduct(T.ctx, { ...product, name: 'Domein {jaar}' });
    const d = await createSalesInvoiceDraft(T.ctx, { contactId: customer, invoiceDate: '2026-04-01', lines: [{ productId: hosting.id }, { productId: domain.id }, { productId: hosting.id, description: 'Eigen tekst' }] });
    expect(d.lines.map((l) => l.description)).toEqual(['Hosting {maand}', 'Domein {jaar}', 'Eigen tekst']);
    const final = await finalizeSalesInvoice(T.ctx, { id: d.id });
    expect(final.lines.map((l) => l.description)).toEqual(['Hosting april 2026', 'Domein 2026', 'Eigen tekst']);
    expect(await getProduct(T.ctx, hosting.id)).toMatchObject({ name: 'Hosting', description: 'Hosting {maand}' });
  });
});

describe('finalizing', () => {
  it('stores the filled-in texts, so the service, the list, the database and the PDF agree', async () => {
    const d = await createSalesInvoiceDraft(T.ctx, {
      contactId: customer,
      invoiceDate: '2026-01-15',
      reference: '{factuurnummer} / {vorig_kwartaal}',
      notes: 'Over {vorige_maand}\n{mand}',
      lines: [line('Hosting {vorige_maand}'), line('Vast')],
    });
    const f = await finalizeSalesInvoice(T.ctx, { id: d.id });
    expect(f).toMatchObject({ status: 'final', dueDate: '2026-02-14', reference: `${f.number} / 4e kwartaal 2025`, notes: 'Over december 2025\n{mand}' });
    expect(f.lines.map((l) => l.description)).toEqual(['Hosting december 2025', 'Vast']);
    expect(f).not.toHaveProperty('filledTexts');
    expect(await getSalesInvoice(T.ctx, f.id)).toEqual(f);
    expect((await listSalesInvoices(T.ctx, { status: 'final' })).items.find((i) => i.id === f.id)?.reference).toBe(f.reference);
    expect(await storedFooter(f.id)).toBe(`Factuur ${f.number}, te betalen voor 14-02-2026. {onbekend}`);
    // The setting keeps its placeholders for the next invoice.
    expect((await getAdministration(T.ctx)).invoiceFooter).toBe(FOOTER);

    const pdf = await pdfText(f.id);
    for (const expected of ['Hosting december 2025', `${f.number} / 4e kwartaal 2025`, 'Over december 2025 {mand}', `Factuur ${f.number}, te betalen voor 14-02-2026. {onbekend}`]) expect(pdf, expected).toContain(expected);
  });

  it('a final text with braces is never filled in, also when it names a placeholder', async () => {
    const odd = (await dutchCustomer(T.ctx, { companyName: 'Firma {maand} BV' })).id;
    const d = await createSalesInvoiceDraft(T.ctx, { contactId: odd, invoiceDate: '2026-05-10', reference: 'Voor {klant}', lines: [line('Werk voor {klant}')] });
    expect(d.filledTexts).toMatchObject({ reference: 'Voor Firma {maand} BV', lines: ['Werk voor Firma {maand} BV'] });
    const f = await finalizeSalesInvoice(T.ctx, { id: d.id });
    const read = await getSalesInvoice(T.ctx, f.id);
    expect(read).toMatchObject({ reference: 'Voor Firma {maand} BV', lines: [{ description: 'Werk voor Firma {maand} BV' }] });
    expect(read).not.toHaveProperty('filledTexts');
    expect(await pdfText(f.id)).toContain('Werk voor Firma {maand} BV');

    // Its credit note has the same texts as the invoice, in the draft, the preview and for good.
    const c = await createCreditNoteDraft(T.ctx, { invoiceId: f.id, invoiceDate: '2026-06-10' });
    expect(c.filledTexts).toMatchObject({ reference: 'Voor Firma {maand} BV', lines: ['Werk voor Firma {maand} BV'], unknownPlaceholders: ['onbekend'] });
    expect(await pdfText(c.id)).toContain('Werk voor Firma {maand} BV');
    expect((await finalizeSalesInvoice(T.ctx, { id: c.id })).lines[0]?.description).toBe('Werk voor Firma {maand} BV');
  });

  it('without a contact person it is the name of the customer', async () => {
    const id = (await dutchCustomer(T.ctx, { companyName: 'Zonder Persoon BV' })).id;
    const d = await createSalesInvoiceDraft(T.ctx, { contactId: id, invoiceDate: '2026-05-11', lines: [line('Overleg met {contactpersoon}')] });
    expect((await finalizeSalesInvoice(T.ctx, { id: d.id })).lines[0]?.description).toBe('Overleg met Zonder Persoon BV');
  });

  it('refuses a text that became too long, says which, and uses no number', async () => {
    const long = (await dutchCustomer(T.ctx, { companyName: 'K'.repeat(200) })).id;
    const d = await createSalesInvoiceDraft(T.ctx, { contactId: long, invoiceDate: '2026-05-12', reference: '{klant}{klant}', notes: `${'n'.repeat(1990)}{klant}`, lines: [line('Kort'), line(`${'x'.repeat(1990)}{klant}`)] });
    const before = await getInvoiceNumbering(T.ctx, { invoiceDate: '2026-05-12' });
    const err = (await finalizeSalesInvoice(T.ctx, { id: d.id }).catch((e: unknown) => e)) as ServiceError;
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.message).toContain('De referentie is na het invullen van de variabelen langer dan 200 tekens.');
    expect(err.message).toContain('De tekst bij Notities is na het invullen van de variabelen langer dan 2000 tekens.');
    expect(err.message).toContain('De omschrijving van regel 2 is na het invullen van de variabelen langer dan 2000 tekens.');
    expect(err.message).not.toContain('regel 1');
    expect(await getSalesInvoice(T.ctx, d.id)).toEqual(d);
    expect(await getInvoiceNumbering(T.ctx, { invoiceDate: '2026-05-12' })).toEqual(before);

    // Exactly the limit is fine.
    await updateSalesInvoiceDraft(T.ctx, { id: d.id, reference: '{klant}', notes: null, lines: [line(`${'x'.repeat(1800)}{klant}`)] });
    const f = await finalizeSalesInvoice(T.ctx, { id: d.id });
    expect(f.reference).toHaveLength(200);
    expect(f.lines[0]?.description).toHaveLength(2000);
  });
});

describe('a credit note', () => {
  it('has the texts with the month of the invoice, and its own footer', async () => {
    const d = await createSalesInvoiceDraft(T.ctx, { contactId: customer, invoiceDate: '2026-01-15', reference: 'Ref {maand}', lines: [line('Hosting {maand}')] });
    const f = await finalizeSalesInvoice(T.ctx, { id: d.id });
    const draft = await createCreditNoteDraft(T.ctx, { invoiceId: f.id, invoiceDate: '2026-07-01' });
    expect(draft).toMatchObject({ reference: 'Ref januari 2026', lines: [{ description: 'Hosting januari 2026' }] });
    await updateSalesInvoiceDraft(T.ctx, { id: draft.id, notes: 'Gecrediteerd in {maand}, zie {factuurnummer}' });
    const c = await finalizeSalesInvoice(T.ctx, { id: draft.id });
    expect(c).toMatchObject({ reference: 'Ref januari 2026', notes: `Gecrediteerd in juli 2026, zie ${c.number}`, lines: [{ description: 'Hosting januari 2026' }] });
    // A credit note has no payment term: it is due on its own date, as stored.
    expect(c.dueDate).toBe('2026-07-01');
    expect(await storedFooter(c.id)).toBe(`Factuur ${c.number}, te betalen voor 01-07-2026. {onbekend}`);
    expect(await storedFooter(f.id)).toBe(`Factuur ${f.number}, te betalen voor 14-02-2026. {onbekend}`);
  });
});

it('a later change of the footer or the contact does not change a final invoice', async () => {
  const contact = (await dutchCustomer(T.ctx, { companyName: 'Oude naam BV' })).id;
  const d = await createSalesInvoiceDraft(T.ctx, { contactId: contact, invoiceDate: '2026-08-01', lines: [line('Voor {klant}')] });
  const f = await finalizeSalesInvoice(T.ctx, { id: d.id });
  await updateContact(T.ctx, { id: contact, companyName: 'Nieuwe naam BV' });
  await updateAdministration(T.ctx, { invoiceFooter: 'Nieuw {jaar}' });
  try {
    expect((await getSalesInvoice(T.ctx, f.id)).lines[0]?.description).toBe('Voor Oude naam BV');
    expect(await pdfText(f.id)).toContain(`Factuur ${f.number}, te betalen voor 15-08-2026.`);
  } finally {
    await updateAdministration(T.ctx, { invoiceFooter: FOOTER });
  }
});

it('an imported invoice keeps its texts', async () => {
  const U = await createTenant('Import met accolades BV');
  await completeSeller(U.ctx);
  const xaf = new TextDecoder().decode(miniXaf({ txs: [{ date: '2025-03-01', lines: [['1300', 12100, 'A'], ['8000', -12100]] }] })).replaceAll('doc 1', 'doc {maand}');
  await importAuditfile(U.ctx, new TextEncoder().encode(xaf));
  const [imported] = (await listSalesInvoices(U.ctx, { status: 'final' })).items;
  expect(imported).toMatchObject({ isImported: true });
  const read = await getSalesInvoice(U.ctx, imported!.id);
  expect(`${read.number} ${read.notes}`).toContain('{maand}');
  expect(read).not.toHaveProperty('filledTexts');
});

it('an invoice without placeholders is stored as before', async () => {
  const f = await finalInvoice(T.ctx, customer);
  expect(f).toMatchObject({ reference: null, notes: null, lines: [{ description: 'Ontwikkelwerk' }] });
});
