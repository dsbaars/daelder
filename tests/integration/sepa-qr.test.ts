import { extractText } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEPA_QR_DEFAULT_TEXT } from '../../src/core/sepa-qr';
import { type InvoiceView, type SellerSnapshot, invoiceQrPayload, renderInvoiceHtml } from '../../src/lib/pdf/invoice-html';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { getAdministration, updateAdministration } from '../../src/services/administration';
import { createCreditNoteDraft, finalizeSalesInvoice, getSalesInvoicePdf } from '../../src/services/sales-invoices';
import { asOwner, createTenant } from '../helpers/db';
import { completeSeller, draft, dutchCustomer, finalInvoice } from '../helpers/sales';

// B152: the setting, its value in the snapshot, and which invoices get a code. The text of the code is tested in src/core.

const LINE = SEPA_QR_DEFAULT_TEXT;

afterAll(async () => {
  await closePdfBrowser();
});

describe('SEPA QR code on invoices', () => {
  let T: Awaited<ReturnType<typeof createTenant>>;
  let customer: string;
  beforeAll(async () => {
    T = await createTenant('QR BV');
    await completeSeller(T.ctx, 'QR Studio');
    customer = (await dutchCustomer(T.ctx)).id;
  });

  const setting = (sepaQrCode: boolean) => updateAdministration(T.ctx, { sepaQrCode });
  const pdfText = async (id: string) => (await extractText(new Uint8Array((await getSalesInvoicePdf(T.ctx, id)).bytes), { mergePages: true })).text.replace(/\s+/g, ' ');
  const snapshot = async (id: string) => (await asOwner<{ s: SellerSnapshot }>('select seller_snapshot as s from sales_invoices where id = $1', [id])).rows[0]!.s;

  it('is off until the owner turns it on', async () => {
    expect((await getAdministration(T.ctx)).sepaQrCode).toBe(false);
    const inv = await finalInvoice(T.ctx, customer);
    expect((await snapshot(inv.id)).sepaQrCode).toBe(false);
    expect(await pdfText(inv.id)).not.toContain(LINE);
  });

  it('is on a final invoice, not on its draft and not on a credit note', async () => {
    await setting(true);
    const d = await draft(T.ctx, customer);
    expect(await pdfText(d.id)).not.toContain(LINE);
    await finalizeSalesInvoice(T.ctx, { id: d.id });
    const text = await pdfText(d.id);
    expect(text).toContain(LINE);
    // The details stay on the invoice as text, so people can check the code.
    expect(text).toContain('Graag betaling van EUR 121,00');
    expect(text).toContain('op NL91ABNA0417164300 t.n.v. QR Studio Eenmanszaak');
    const cn = await finalizeSalesInvoice(T.ctx, { id: (await createCreditNoteDraft(T.ctx, { invoiceId: d.id, invoiceDate: '2026-06-20' })).id });
    expect(await pdfText(cn.id)).not.toContain(LINE);
  });

  it('follows the setting of the moment the invoice became final, also when the PDF is made later', async () => {
    await setting(true);
    const withCode = await finalInvoice(T.ctx, customer);
    await setting(false);
    const withoutCode = await finalInvoice(T.ctx, customer);
    expect(await pdfText(withCode.id)).toContain(LINE);
    const stored = await getSalesInvoicePdf(T.ctx, withoutCode.id);
    await setting(true);
    const again = await getSalesInvoicePdf(T.ctx, withoutCode.id);
    expect(again.documentId).toBe(stored.documentId);
    expect(Buffer.from(again.bytes).equals(Buffer.from(stored.bytes))).toBe(true);
    expect(await pdfText(withoutCode.id)).not.toContain(LINE);
  });

  it('prints the own text of the moment the invoice became final, or none at all', async () => {
    await updateAdministration(T.ctx, { sepaQrCode: true, sepaQrText: '  Betaal met je bank-app  ' });
    const own = await finalInvoice(T.ctx, customer);
    await updateAdministration(T.ctx, { sepaQrText: '' });
    const none = await finalInvoice(T.ctx, customer);
    await updateAdministration(T.ctx, { sepaQrText: null });
    const standard = await finalInvoice(T.ctx, customer);
    expect((await snapshot(own.id)).sepaQrText).toBe('Betaal met je bank-app');
    expect((await snapshot(none.id)).sepaQrText).toBe('');
    expect((await snapshot(standard.id)).sepaQrText).toBe(LINE);
    const ownText = await pdfText(own.id);
    expect(ownText).toContain('Betaal met je bank-app');
    expect(ownText).not.toContain(LINE);
    expect(await pdfText(none.id)).not.toContain('bank-app');
    expect(await pdfText(standard.id)).toContain(LINE);
  });

  it('refuses a text of more than 100 characters', async () => {
    await expect(updateAdministration(T.ctx, { sepaQrText: 'a'.repeat(101) })).rejects.toThrow();
    expect((await updateAdministration(T.ctx, { sepaQrText: 'a'.repeat(100) })).sepaQrText).toHaveLength(100);
    await updateAdministration(T.ctx, { sepaQrText: null });
  });

  it('never stops an invoice: without a possible code it is made final and printed without one', async () => {
    await setting(true);
    const refused = [{ legalName: 'Naam '.repeat(15).trim() }, { iban: null }, { iban: 'GB29NWBK60161331926819' }];
    for (const change of refused) {
      await updateAdministration(T.ctx, change);
      const inv = await finalInvoice(T.ctx, customer);
      expect((await snapshot(inv.id)).sepaQrCode).toBe(true);
      const text = await pdfText(inv.id);
      expect(text).toContain(`Factuurnummer ${inv.number}`);
      expect(text).not.toContain(LINE);
      await completeSeller(T.ctx, 'QR Studio');
    }
  });
});

describe('the code in the HTML', () => {
  const view: InvoiceView = {
    kind: 'invoice',
    status: 'final',
    number: '2026-0001',
    invoiceDate: '2026-06-15',
    deliveryDate: null,
    dueDate: '2026-06-29',
    reference: null,
    notes: null,
    seller: { name: 'Voorbeeld Studio', addressLine1: null, addressLine2: null, postalCode: null, city: null, countryCode: 'NL', kvkNumber: '12345678', vatId: null, iban: 'NL91ABNA0417164300', email: null, phone: null, invoiceFooter: null, logoDocumentId: null, sepaQrCode: true, sepaQrText: LINE },
    buyer: { companyName: 'Klant BV', attention: null, addressLine1: null, addressLine2: null, postalCode: null, city: null, countryCode: 'NL', vatId: null, kvkNumber: null },
    lines: [],
    vat: { perCode: [], credited: null },
    subtotalCents: 20000,
    vatCents: 4200,
    totalCents: 24200,
  };

  it('repeats what is on the invoice', () => {
    expect(invoiceQrPayload(view)).toBe('BCD\n002\n1\nSCT\n\nVoorbeeld Studio\nNL91ABNA0417164300\nEUR242.00\n\n\n2026-0001');
    expect(renderInvoiceHtml(view)).toContain('<svg');
  });

  it('has its text below it, escaped, or only the code when the text is empty', () => {
    const html = (sepaQrText: string) => renderInvoiceHtml({ ...view, seller: { ...view.seller, sepaQrText } });
    expect(html(LINE)).toContain(`</svg>${LINE}</div>`);
    expect(html('Scan <b> & betaal')).toContain('</svg>Scan &lt;b&gt; &amp; betaal</div>');
    expect(html('')).toContain('</svg></div>');
  });

  it('is absent on a snapshot from before the setting, a draft, a credit note and an amount that cannot be paid', () => {
    const before: Partial<SellerSnapshot> = { ...view.seller };
    delete before.sepaQrCode;
    const without: Partial<InvoiceView>[] = [{ seller: before as SellerSnapshot }, { status: 'draft', number: null }, { kind: 'credit_note' }, { totalCents: 0 }, { totalCents: -24200 }];
    for (const over of without) {
      expect(invoiceQrPayload({ ...view, ...over })).toBeNull();
      expect(renderInvoiceHtml({ ...view, ...over })).not.toContain('<svg');
    }
  });

  it('draws the longest text the standard allows, in the largest version of the standard', () => {
    const longest = { ...view, number: '1'.repeat(74), seller: { ...view.seller, name: '€'.repeat(70) } };
    expect(new TextEncoder().encode(invoiceQrPayload(longest)!).length).toBe(331);
    // Version 13 has 69 modules, plus the quiet zone of 4 on both sides.
    expect(renderInvoiceHtml(longest)).toContain('viewBox="0 0 77 77"');
  });
});
