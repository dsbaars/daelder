import '../helpers/storage';
import pg from 'pg';
import { extractText } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { updateAdministration } from '../../src/services/administration';
import { type Ctx, ServiceError } from '../../src/services/context';
import { createContact, getContact, updateContact } from '../../src/services/contacts';
import { listInvoiceLanguages, updateInvoiceLanguages } from '../../src/services/invoice-languages';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice, getSalesInvoicePdf, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { asOwner, createTenant, inAppTransaction, ownerUrl } from '../helpers/db';
import { completeSeller, draft, dutchCustomer, finalInvoice, germanCustomer } from '../helpers/sales';

// Issue 40 (B156, B157): the language of contacts and invoices, the settings per language, and what is fixed once final.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const code = (e: unknown) => (e instanceof ServiceError ? e.code : String(e));
const printed = async (ctx: Ctx, id: string) => (await extractText(new Uint8Array((await getSalesInvoicePdf(ctx, id)).bytes), { mergePages: true })).text.replace(/\s+/g, ' ');
/** Of Dutch and English; there may be more languages. */
const settings = async (ctx: Ctx) => (await listInvoiceLanguages(ctx)).filter((l) => l.language === 'nl' || l.language === 'en');
const snapshot = async (id: string) => (await asOwner<{ s: Record<string, unknown> }>('select seller_snapshot as s from sales_invoices where id = $1', [id])).rows[0]!.s;

/** Changes what no role of the app can change: only to make a row as an older version or an import left it. */
async function withoutTriggers(query: string, values: unknown[]) {
  const url = new URL(process.env.DATABASE_SUPERUSER_URL ?? '');
  url.pathname = new URL(ownerUrl()).pathname;
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    await c.query('set session_replication_role = replica');
    expect((await c.query(query, values)).rowCount).toBe(1);
  } finally {
    await c.end();
  }
}

afterAll(async () => {
  await closePdfBrowser();
});

describe('the language of contacts and drafts', () => {
  let T: Tenant;
  let dutch: string;
  let english: string;
  beforeAll(async () => {
    T = await createTenant('Talen BV');
    await completeSeller(T.ctx);
    dutch = (await dutchCustomer(T.ctx)).id;
    english = (await dutchCustomer(T.ctx, { companyName: 'Example Ltd', language: 'en' })).id;
  });

  it('a contact is Dutch unless chosen otherwise, whatever its country', async () => {
    const german = await germanCustomer(T.ctx);
    expect(german.language).toBe('nl');
    expect((await updateContact(T.ctx, { id: german.id, language: 'en' })).language).toBe('en');
    expect((await updateContact(T.ctx, { id: german.id, city: 'Hamburg' })).language).toBe('en');
    expect((await getContact(T.ctx, german.id)).language).toBe('en');
  });

  it('refuses a language the app does not have', async () => {
    await expect(createContact(T.ctx, { companyName: 'x', language: 'xx' as never })).rejects.toSatisfy((e) => code(e) === 'validation');
    await expect(updateContact(T.ctx, { id: dutch, language: 'EN' as never })).rejects.toSatisfy((e) => code(e) === 'validation');
    await expect(createSalesInvoiceDraft(T.ctx, { contactId: dutch, language: 'xx' as never })).rejects.toSatisfy((e) => code(e) === 'validation');
  });

  it('a draft takes the language of the contact, or the given one, and keeps it when the contact changes', async () => {
    const d = await draft(T.ctx, english);
    expect(d.language).toBe('en');
    expect((await createSalesInvoiceDraft(T.ctx, { contactId: english, language: 'nl' })).language).toBe('nl');
    await updateContact(T.ctx, { id: english, language: 'nl' });
    expect((await getSalesInvoice(T.ctx, d.id)).language).toBe('en');
    await updateContact(T.ctx, { id: english, language: 'en' });
  });

  it('another customer brings its own language, unless one is given', async () => {
    const d = await draft(T.ctx, dutch);
    expect((await updateSalesInvoiceDraft(T.ctx, { id: d.id, contactId: english })).language).toBe('en');
    expect((await updateSalesInvoiceDraft(T.ctx, { id: d.id, language: 'nl' })).language).toBe('nl');
    // The same customer again is not another customer.
    expect((await updateSalesInvoiceDraft(T.ctx, { id: d.id, contactId: english, notes: 'x' })).language).toBe('nl');
    expect((await updateSalesInvoiceDraft(T.ctx, { id: d.id, contactId: dutch, language: 'en' })).language).toBe('en');
  });

  it('a credit note takes the language of its invoice, and a final invoice keeps its own', async () => {
    const inv = await finalInvoice(T.ctx, english);
    await updateContact(T.ctx, { id: english, language: 'nl' });
    const credit = await createCreditNoteDraft(T.ctx, { invoiceId: inv.id });
    expect(credit.language).toBe('en');
    expect((await updateSalesInvoiceDraft(T.ctx, { id: credit.id, language: 'nl' })).language).toBe('nl');
    await expect(updateSalesInvoiceDraft(T.ctx, { id: inv.id, language: 'nl' })).rejects.toSatisfy((e) => code(e) === 'validation');
    await expect(asOwner(`update sales_invoices set language = 'nl' where id = $1`, [inv.id])).rejects.toThrow(/cannot be changed/);
    await updateContact(T.ctx, { id: english, language: 'en' });
  });

  it('a credit note for an imported invoice takes the language of the customer', async () => {
    const { id } = await finalInvoice(T.ctx, dutch);
    await updateContact(T.ctx, { id: dutch, language: 'en' });
    try {
      // Only an import makes such a row. For the credit note it only matters that it says so.
      await withoutTriggers('update sales_invoices set is_imported = true, ledger_import_id = uuidv7() where id = $1', [id]);
      expect((await createCreditNoteDraft(T.ctx, { invoiceId: id })).language).toBe('en');
    } finally {
      await withoutTriggers('update sales_invoices set is_imported = false, ledger_import_id = null where id = $1', [id]);
      await updateContact(T.ctx, { id: dutch, language: 'nl' });
    }
  });
});

describe('the settings per language', () => {
  let T: Tenant;
  beforeAll(async () => {
    T = await createTenant('Notatie BV');
    await completeSeller(T.ctx);
    await updateAdministration(T.ctx, { invoiceFooter: 'Algemene voettekst' });
  });

  it('start with the numeric date in Dutch and the long one in English, without a footer', async () => {
    expect(await settings(T.ctx)).toEqual([{ language: 'nl', dateNotation: 'numeric', footer: null }, { language: 'en', dateNotation: 'long', footer: null }]);
  });

  it('can be changed and changed back; an empty footer is none', async () => {
    await updateInvoiceLanguages(T.ctx, { languages: [{ language: 'en', dateNotation: 'iso', footer: ' Thank you ' }] });
    expect(await settings(T.ctx)).toEqual([{ language: 'nl', dateNotation: 'numeric', footer: null }, { language: 'en', dateNotation: 'iso', footer: 'Thank you' }]);
    await updateInvoiceLanguages(T.ctx, { languages: [{ language: 'nl', dateNotation: 'long', footer: null }, { language: 'en', dateNotation: 'long', footer: '  ' }] });
    expect(await settings(T.ctx)).toEqual([{ language: 'nl', dateNotation: 'long', footer: null }, { language: 'en', dateNotation: 'long', footer: null }]);
    await updateInvoiceLanguages(T.ctx, { languages: [{ language: 'nl', dateNotation: 'numeric', footer: null }] });
  });

  it('refuses another notation or language', async () => {
    await expect(updateInvoiceLanguages(T.ctx, { languages: [{ language: 'en', dateNotation: 'short' as never, footer: null }] })).rejects.toSatisfy((e) => code(e) === 'validation');
    await expect(updateInvoiceLanguages(T.ctx, { languages: [{ language: 'xx' as never, dateNotation: 'iso', footer: null }] })).rejects.toSatisfy((e) => code(e) === 'validation');
  });

  it('a draft follows them, and a final invoice keeps what it had, also when its PDF is made later', async () => {
    const customer = (await germanCustomer(T.ctx)).id;
    await updateContact(T.ctx, { id: customer, language: 'en' });
    const d = await draft(T.ctx, customer, { code: 'VEUD' });
    const preview = await getSalesInvoicePdf(T.ctx, d.id);
    expect(preview.filename).toBe('invoice-draft.pdf');
    const before = await printed(T.ctx, d.id);
    expect(before).toContain('DRAFT');
    expect(before).toContain('15 June 2026');
    expect(before).toContain('Algemene voettekst');

    await updateInvoiceLanguages(T.ctx, { languages: [{ language: 'en', dateNotation: 'numeric', footer: 'Kind regards' }] });
    const changed = await printed(T.ctx, d.id);
    expect(changed).toContain('15/06/2026');
    expect(changed).toContain('Kind regards');
    expect(changed).not.toContain('Algemene voettekst');

    const inv = await finalizeSalesInvoice(T.ctx, { id: d.id });
    expect(await snapshot(inv.id)).toMatchObject({ language: 'en', dateNotation: 'numeric', invoiceFooter: 'Kind regards' });
    // Everything it could follow changes before anybody opens the PDF.
    await updateInvoiceLanguages(T.ctx, { languages: [{ language: 'en', dateNotation: 'iso', footer: 'Too late' }] });
    await updateAdministration(T.ctx, { invoiceFooter: 'Te laat' });
    await updateContact(T.ctx, { id: customer, language: 'nl' });
    const t = await printed(T.ctx, inv.id);
    for (const expected of [`Invoice number ${inv.number}`, 'Invoice date 15/06/2026', 'Due date 29/06/2026', 'Germany', 'Reverse charge (btw verlegd): EUR 100.00 excl. VAT', 'Customer VAT ID: DE123456789', 'Kind regards']) expect(t).toContain(expected);
    expect(t).not.toMatch(/Too late|Te laat/);
    expect((await getSalesInvoicePdf(T.ctx, inv.id)).filename).toBe(`invoice-${inv.number}.pdf`);

    // The credit note is a new document: in the language of the invoice, with the settings of now.
    const credit = await finalizeSalesInvoice(T.ctx, { id: (await createCreditNoteDraft(T.ctx, { invoiceId: inv.id, invoiceDate: '2026-06-20' })).id });
    const c = await printed(T.ctx, credit.id);
    for (const expected of [`Credit note number ${credit.number}`, `Credit for invoice ${inv.number} dated 2026-06-15.`, 'Total credit EUR -100.00', 'Too late']) expect(c).toContain(expected);
    await updateAdministration(T.ctx, { invoiceFooter: 'Algemene voettekst' });
  });

  it('do not touch an invoice from before this existed', async () => {
    const inv = await finalInvoice(T.ctx, (await dutchCustomer(T.ctx, { companyName: 'Oude klant', countryCode: 'GB' })).id);
    await withoutTriggers(`update sales_invoices set seller_snapshot = seller_snapshot - 'language' - 'dateNotation' where id = $1`, [inv.id]);
    await updateInvoiceLanguages(T.ctx, { languages: [{ language: 'nl', dateNotation: 'long', footer: 'Nieuwe voettekst' }] });
    const t = await printed(T.ctx, inv.id);
    for (const expected of ['Gouda GB', 'Factuurdatum 15-06-2026', 'voor 29-06-2026 op', 'Algemene voettekst']) expect(t).toContain(expected);
    expect(t).not.toContain('Nieuwe voettekst');
  });
});

describe('isolation of the settings per language', () => {
  let A: Tenant;
  let B: Tenant;
  const rowsOfB = async () => (await asOwner('select * from invoice_language_settings where administration_id = $1 order by language', [B.administrationId])).rows;
  beforeAll(async () => {
    A = await createTenant('Taal A');
    B = await createTenant('Taal B');
    await updateInvoiceLanguages(B.ctx, { languages: [{ language: 'en', dateNotation: 'iso', footer: 'Van B' }] });
  });

  it('A reads and changes nothing of B through the services', async () => {
    const before = await rowsOfB();
    expect(before).toHaveLength(1);
    expect((await settings(A.ctx)).map((l) => [l.dateNotation, l.footer])).toEqual([['numeric', null], ['long', null]]);
    const claiming = { ...A.ctx, administrationId: B.administrationId };
    await expect(listInvoiceLanguages(claiming)).rejects.toSatisfy((e) => code(e) === 'forbidden');
    await expect(updateInvoiceLanguages(claiming, { languages: [{ language: 'en', dateNotation: 'long', footer: 'Hacked' }] })).rejects.toSatisfy((e) => code(e) === 'forbidden');
    await updateInvoiceLanguages(A.ctx, { languages: [{ language: 'en', dateNotation: 'long', footer: 'Van A' }] });
    expect(await rowsOfB()).toEqual(before);
  });

  it('the database refuses it too, and deleting altogether', async () => {
    const before = await rowsOfB();
    const as = { userId: A.userId, administrationId: A.administrationId };
    await inAppTransaction(as, async (c) => {
      expect((await c.query('select footer from invoice_language_settings')).rows).toEqual([{ footer: 'Van A' }]);
      expect((await c.query(`update invoice_language_settings set footer = 'x' where administration_id = $1`, [B.administrationId])).rowCount).toBe(0);
    }).then((e) => expect(e).toBeUndefined());
    expect((await inAppTransaction(as, async (c) => void (await c.query(`insert into invoice_language_settings values ($1, 'nl', 'iso', 'x')`, [B.administrationId]))))?.message).toMatch(/row-level security/);
    expect((await inAppTransaction(as, async (c) => void (await c.query('delete from invoice_language_settings'))))?.message).toMatch(/permission denied/);
    await inAppTransaction({}, async (c) => expect((await c.query('select 1 from invoice_language_settings')).rowCount).toBe(0)).then((e) => expect(e).toBeUndefined());
    expect(await rowsOfB()).toEqual(before);
  });
});
