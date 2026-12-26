import '../helpers/storage';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EMAIL_TEXTS, type EmailKind, SENDING_TIMEOUT_MS } from '../../src/core/invoice-email';
import { addDays } from '../../src/core/sales-invoice';
import { today } from '../../src/core/today';
import { setRateLimitsForTests } from '../../src/lib/rate-limit';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { updateAdministration } from '../../src/services/administration';
import { listAuditLog } from '../../src/services/audit-log';
import { bookBankTransaction, importBankFile, listBankTransactions, reverseBankBooking } from '../../src/services/bank';
import { updateContact } from '../../src/services/contacts';
import { type Ctx, ServiceError } from '../../src/services/context';
import { getEmailStatus, listEmailTexts, restoreEmailText, sendTestEmail, updateEmailText } from '../../src/services/email-settings';
import { type SendInvoiceEmailResult, getInvoiceEmailOptions, listOverdueInvoices, offerPaymentConfirmations, previewInvoiceEmail, sendInvoiceEmail } from '../../src/services/invoice-emails';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { createCreditNoteDraft, finalizeSalesInvoice, getSalesInvoice, getSalesInvoicePdf, getSalesInvoiceWithEmails, listSalesInvoices } from '../../src/services/sales-invoices';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, inAppTransaction } from '../helpers/db';
import { importAuditfile } from '../helpers/ledger-import';
import { useMailServer } from '../helpers/mail';
import { addPerson } from '../helpers/members';
import { miniXaf } from '../helpers/mini-xaf';
import { completeSeller, draft, dutchCustomer, finalInvoice } from '../helpers/sales';
import { type SmtpServer, readMail } from '../helpers/smtp-server';

// Issue #45: sending with a local mail server, only invented data.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const code = (e: unknown) => (e instanceof ServiceError ? e.code : String(e));
const refused = (c: string) => (e: unknown) => code(e) === c;
const IBAN = 'NL20INGB0001234567';
const OLD = addDays(today(), -60);

let T: Tenant;
let customer: string;
let mail: SmtpServer;
let balance = 100_000;
let payments = 0;
const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

beforeAll(async () => {
  T = await createTenant('Mail');
  await completeSeller(T.ctx, 'Voorbeeld');
  customer = (await dutchCustomer(T.ctx, { companyName: 'Klant BV', attention: 'J. Jansen', email: 'klant@example.com' })).id;
});
beforeEach(async () => {
  mail = await useMailServer();
});
afterEach(async () => {
  await mail.close();
  vi.unstubAllEnvs();
  setRateLimitsForTests(undefined);
});
afterAll(() => closePdfBrowser());

/** Looks at the email and sends it as it is, like the screen does. */
async function send(ctx: Ctx, invoiceId: string, kind: EmailKind | 'reminder', over: Partial<Parameters<typeof sendInvoiceEmail>[1]> = {}): Promise<SendInvoiceEmailResult> {
  const p = await previewInvoiceEmail(ctx, { invoiceId, kind });
  return sendInvoiceEmail(ctx, { invoiceId, kind: p.kind, recipient: p.recipient, subject: p.subject, body: p.body, sequenceNo: p.sequenceNo, openCents: p.openCents, ...over });
}

/** A payment from the bank for these invoices, each on its own day: the import skips one that looks the same. */
async function pay(ctx: Ctx, invoiceIds: string[], amountCents: number, booking: object = {}): Promise<string> {
  const description = randomUUID();
  await importBankFile(ctx, { filename: 'ing.csv', bytes: ingCsv(IBAN, [{ date: addDays(today(), (payments += 1) - 40), amountCents, name: 'Iemand', description }], balance) });
  balance += amountCents;
  const t = (await listBankTransactions(ctx, { status: 'unprocessed', limit: 100 })).items.find((x) => x.description?.includes(description))!;
  await bookBankTransaction(ctx, { id: t.id, booking: { type: 'match', items: invoiceIds.map((id) => ({ kind: 'sales_invoice' as const, id })), difference: 'leave_open', ...booking } });
  return t.id;
}

const rows = (invoiceId: string) => asOwner<{ status: string; failure: string | null; sequence_no: number; document_id: string | null }>('select status, failure, sequence_no, document_id from invoice_emails where sales_invoice_id = $1 order by sequence_no', [invoiceId]).then((r) => r.rows);
const invoiceRow = (id: string) => asOwner('select * from sales_invoices where id = $1', [id]).then((r) => r.rows[0]);

describe('sending an invoice', () => {
  it('sends the stored PDF with the text of the administration, and keeps the history', async () => {
    const invoice = await finalInvoice(T.ctx, customer);
    const before = await invoiceRow(invoice.id);
    const preview = await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' });
    expect(preview).toMatchObject({ recipient: 'klant@example.com', from: 'post@example.com', fromName: 'Voorbeeld Eenmanszaak', replyTo: 'factuur@example.test', attachment: `factuur-${invoice.number}.pdf`, sequenceNo: 1, openCents: 12100, warnings: [] });
    expect(preview.subject).toBe(`Factuur ${invoice.number} van Voorbeeld Eenmanszaak`);
    expect(preview.body).toContain('Beste J. Jansen,');
    expect(preview.body).toContain('EUR 121,00');
    expect(preview.body).not.toMatch(/[{}]/);
    // Looking sends and stores nothing.
    expect(mail.received).toHaveLength(0);
    expect(await rows(invoice.id)).toEqual([]);

    expect(await sendInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice', recipient: ' ander@example.com ', subject: 'Eigen onderwerp', body: 'Eigen tekst €\nmet {iban}', sequenceNo: 1, openCents: 12100 })).toEqual({ status: 'sent', failure: null, nextSequenceNo: 2 });
    expect(mail.received).toHaveLength(1);
    expect(mail.received[0]).toMatchObject({ from: 'post@example.com', to: ['ander@example.com'] });
    const received = readMail(mail.received[0]!.raw);
    expect(received.headers).toMatch(/^From: "?Voorbeeld Eenmanszaak"? <post@example\.com>\r$/m);
    expect(received.headers).toMatch(/^Reply-To: factuur@example\.test\r$/m);
    expect(received.headers).toMatch(/^Subject: Eigen onderwerp\r$/m);
    // What the user typed is sent as it is, not searched for placeholders again.
    expect(received.text.trim()).toBe('Eigen tekst €\nmet {iban}');
    const stored = await getSalesInvoicePdf(T.ctx, invoice.id);
    expect(received.attachments).toEqual([{ filename: `factuur-${invoice.number}.pdf`, bytes: Buffer.from(stored.bytes) }]);

    const [email] = (await getSalesInvoiceWithEmails(T.ctx, invoice.id)).emails;
    expect(email).toMatchObject({ kind: 'invoice', kindName: 'Factuur', recipient: 'ander@example.com', subject: 'Eigen onderwerp', status: 'sent', failure: null, hasAttachment: true, sentByName: 'Mail', openCents: 12100 });
    expect(email).not.toHaveProperty('body');
    expect((await getInvoiceEmailOptions(T.ctx, invoice.id)).history[0]!.body).toBe('Eigen tekst €\nmet {iban}');
    expect(await invoiceRow(invoice.id)).toEqual(before);
    // Again: the same file, a new line in the history, and the screen says it went out before.
    const again = await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' });
    expect(again.sequenceNo).toBe(2);
    expect(again.warnings).toEqual([expect.stringMatching(/al verstuurd op .* naar ander@example\.com/)]);
    await send(T.ctx, invoice.id, 'invoice');
    expect(readMail(mail.received[1]!.raw).attachments[0]!.bytes.equals(Buffer.from(stored.bytes))).toBe(true);
    const history = await rows(invoice.id);
    expect(history.map((r) => r.document_id)).toEqual([stored.documentId, stored.documentId]);
  });

  it('records who sent what in the audit log, without address or text', async () => {
    const invoice = await finalInvoice(T.ctx, customer);
    await send(T.ctx, invoice.id, 'invoice', { subject: 'Geheim onderwerp' });
    const { items } = await listAuditLog(T.ctx, { limit: 10 });
    const own = items.filter((i) => i.action === 'invoice_email.send' && i.entityId === invoice.id);
    expect(own.map((i) => i.details)).toEqual([`Factuur, ${invoice.number}, aangenomen door de mailserver`, `Factuur, ${invoice.number}, versturen gestart`]);
    const raw = await asOwner<{ summary: unknown }>(`select summary from audit_log where administration_id = $1 and action = 'invoice_email.send'`, [T.administrationId]);
    expect(JSON.stringify(raw.rows)).not.toMatch(/@|Geheim|Beste/);
  });

  it('sends a credit note as a credit note', async () => {
    const invoice = await finalInvoice(T.ctx, customer);
    const note = await finalizeSalesInvoice(T.ctx, { id: (await createCreditNoteDraft(T.ctx, { invoiceId: invoice.id })).id });
    await expect(previewInvoiceEmail(T.ctx, { invoiceId: note.id, kind: 'invoice' })).rejects.toSatisfy(refused('validation'));
    expect(await send(T.ctx, note.id, 'credit_note')).toMatchObject({ status: 'sent' });
    const received = readMail(mail.received[0]!.raw);
    expect(received.headers).toContain(`Subject: Creditfactuur ${note.number}`);
    expect(received.attachments[0]!.filename).toBe(`creditfactuur-${note.number}.pdf`);
    // The invoice is settled by the note, not by a payment.
    expect((await getInvoiceEmailOptions(T.ctx, invoice.id)).kinds).toEqual(['invoice']);
  });

  it('refuses a draft, a wrong address and a subject of two lines, and sends nothing', async () => {
    const concept = await draft(T.ctx, customer);
    await expect(previewInvoiceEmail(T.ctx, { invoiceId: concept.id, kind: 'invoice' })).rejects.toThrow(/definitief/);
    const invoice = await finalInvoice(T.ctx, customer);
    for (const over of [{ recipient: '' }, { recipient: 'a@example.com, b@example.com' }, { recipient: 'a@example.com\r\nBcc: b@example.com' }, { recipient: '-oQ/tmp@example.com' }, { subject: 'a\r\nBcc: b@example.com' }, { subject: ' ' }, { body: '' }, { body: 'x'.repeat(5001) }]) {
      await expect(send(T.ctx, invoice.id, 'invoice', over), JSON.stringify(over).slice(0, 80)).rejects.toSatisfy(refused('validation'));
    }
    await expect(sendInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice', recipient: 'a@example.com', subject: 'x', body: 'x', sequenceNo: 1, openCents: 12100, attachments: ['/etc/passwd'], headers: {} } as never)).rejects.toSatisfy(refused('validation'));
    expect(mail.received).toHaveLength(0);
    expect(await rows(invoice.id)).toEqual([]);
  });

  it('fills in a value once and keeps it on one line in the subject', async () => {
    const odd = (await dutchCustomer(T.ctx, { companyName: '{iban} & Zn', email: 'odd@example.com' })).id;
    await updateEmailText(T.ctx, { kind: 'invoice', subject: 'Voor {klant}', body: 'Aan {contactpersoon}' });
    const invoice = await finalInvoice(T.ctx, odd);
    expect(await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' })).toMatchObject({ subject: 'Voor {iban} & Zn', body: 'Aan {iban} & Zn', warnings: [] });
    await restoreEmailText(T.ctx, { kind: 'invoice' });
  });
});

describe('no double emails', () => {
  it('sends one email for two clicks or two tabs at the same moment', async () => {
    mail.options.delayMs = 300;
    const invoice = await finalInvoice(T.ctx, customer);
    const results = await Promise.allSettled([send(T.ctx, invoice.id, 'invoice'), send(T.ctx, invoice.id, 'invoice'), send(T.ctx, invoice.id, 'invoice')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(code(r.reason)).toBe('conflict');
    expect(mail.received).toHaveLength(1);
    expect(await rows(invoice.id)).toMatchObject([{ status: 'sent' }]);
  });

  it('refuses a screen that was opened before the last email', async () => {
    const invoice = await finalInvoice(T.ctx, customer);
    const old = await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' });
    await send(T.ctx, invoice.id, 'invoice');
    await expect(send(T.ctx, invoice.id, 'invoice', { sequenceNo: old.sequenceNo })).rejects.toThrow(/intussen al een e-mail/);
    expect(mail.received).toHaveLength(1);
  });

  it('saves the email as "sending" before it goes out', async () => {
    mail.options.delayMs = 400;
    const invoice = await finalInvoice(T.ctx, customer);
    const sending = send(T.ctx, invoice.id, 'invoice');
    await vi.waitFor(async () => expect(await rows(invoice.id)).toEqual([expect.objectContaining({ status: 'sending' })]), { timeout: 10_000 });
    expect(mail.received).toHaveLength(0);
    await expect(send(T.ctx, invoice.id, 'invoice')).rejects.toThrow(/op dit moment al/);
    await sending;
    expect(await rows(invoice.id)).toEqual([expect.objectContaining({ status: 'sent' })]);
  });

  it('is failed with a refusal and can be tried again with the same text', async () => {
    mail.options.refuse = 'RCPT';
    const invoice = await finalInvoice(T.ctx, customer);
    expect(await send(T.ctx, invoice.id, 'invoice')).toEqual({ status: 'failed', failure: 'De mailserver weigerde het adres van de ontvanger.', nextSequenceNo: 2 });
    mail.options.refuse = undefined;
    expect(await send(T.ctx, invoice.id, 'invoice', { sequenceNo: 2 })).toMatchObject({ status: 'sent' });
    expect(await rows(invoice.id)).toMatchObject([{ status: 'failed', failure: 'recipient' }, { status: 'sent', failure: null }]);
  });

  it('is unknown, with a warning, when the connection breaks after the message', async () => {
    mail.options.drop = 'message';
    const invoice = await finalInvoice(T.ctx, customer);
    expect(await send(T.ctx, invoice.id, 'invoice')).toMatchObject({ status: 'unknown' });
    expect((await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' })).warnings).toEqual([expect.stringMatching(/niet bekend.*dubbel/)]);
  });

  it('shows an email that the app never finished as unknown, never sends it by itself, and lets the user go on', async () => {
    const invoice = await finalInvoice(T.ctx, customer);
    const pdf = await getSalesInvoicePdf(T.ctx, invoice.id);
    const start = new Date(Date.now() - SENDING_TIMEOUT_MS - 60_000).toISOString();
    await asOwner(
      `insert into invoice_emails (administration_id, sales_invoice_id, sequence_no, kind, language, recipient, subject, body, document_id, open_cents, created_by_user_id, created_at)
       values ($1, $2, 1, 'invoice', 'nl', 'klant@example.com', 'x', 'x', $3, 12100, $4, $5)`,
      [T.administrationId, invoice.id, pdf.documentId, T.userId, start],
    );
    expect((await getSalesInvoiceWithEmails(T.ctx, invoice.id)).emails).toMatchObject([{ status: 'unknown', failure: expect.stringMatching(/gestopt/) }]);
    expect(mail.received).toHaveLength(0);
    expect((await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' })).warnings).toEqual([expect.stringMatching(/niet bekend/)]);
    await send(T.ctx, invoice.id, 'invoice');
    expect(await rows(invoice.id)).toMatchObject([{ status: 'unknown', failure: 'interrupted' }, { status: 'sent' }]);
  });

  it('says unknown when the result cannot be saved', async () => {
    mail.options.delayMs = 500;
    const helper = await addPerson(T.administrationId, 'bookkeeper', 'Hulp');
    const invoice = await finalInvoice(T.ctx, customer);
    const sending = send(helper.ctx, invoice.id, 'invoice');
    await vi.waitFor(async () => expect(await rows(invoice.id)).toHaveLength(1), { timeout: 10_000 });
    await asOwner('delete from memberships where administration_id = $1 and user_id = $2', [T.administrationId, helper.userId]);
    expect(await sending).toMatchObject({ status: 'unknown', nextSequenceNo: 2 });
    expect(await rows(invoice.id)).toMatchObject([{ status: 'sending' }]);
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/klant@|Beste/);
  });
});

describe('reminders', () => {
  const late = () => finalInvoice(T.ctx, customer, { invoiceDate: OLD });

  it('suggests the next reminder, attaches the same PDF and leaves the choice to the user', async () => {
    const invoice = await late();
    const first = await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'reminder' });
    expect(first).toMatchObject({ kind: 'reminder_first', suggestedKind: 'reminder_first', kinds: ['reminder_first', 'reminder_second', 'reminder_final'], attachment: `factuur-${invoice.number}.pdf` });
    expect(first.body).toContain('EUR 121,00');
    await send(T.ctx, invoice.id, 'reminder');
    expect((await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'reminder' })).kind).toBe('reminder_second');
    expect((await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'reminder_final' })).suggestedKind).toBe('reminder_second');
    // One that failed does not count.
    mail.options.refuse = 'RCPT';
    await send(T.ctx, invoice.id, 'reminder_second');
    expect((await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'reminder' })).kind).toBe('reminder_second');
  });

  it('is only for an invoice that is overdue and open', async () => {
    const fresh = await finalInvoice(T.ctx, customer, { invoiceDate: today() });
    await expect(previewInvoiceEmail(T.ctx, { invoiceId: fresh.id, kind: 'reminder' })).rejects.toThrow(/vervaldatum/);
    expect((await getInvoiceEmailOptions(T.ctx, fresh.id)).kinds).toEqual(['invoice']);
    const invoice = await late();
    await pay(T.ctx, [invoice.id], 12100);
    await expect(previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'reminder' })).rejects.toThrow(/niets meer open/);
  });

  it('checks the open amount again just before sending', async () => {
    const invoice = await late();
    const preview = await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'reminder' });
    const go = () => sendInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: preview.kind, recipient: preview.recipient, subject: preview.subject, body: preview.body, sequenceNo: preview.sequenceNo, openCents: preview.openCents });
    const part = await pay(T.ctx, [invoice.id], 2100);
    await expect(go()).rejects.toThrow(/EUR 100,00 in plaats van EUR 121,00/);
    await reverseBankBooking(T.ctx, { id: part });
    await pay(T.ctx, [invoice.id], 12100);
    await expect(go()).rejects.toThrow(/niets meer open/);
    expect(mail.received).toHaveLength(0);
  });

  it('lists every overdue invoice with its amount, the last reminder and until when payments are known', async () => {
    const own = await createTenant('Herinneringen');
    await completeSeller(own.ctx, 'Tweede');
    const with_ = (await dutchCustomer(own.ctx, { companyName: 'Met adres', email: 'a@example.com' })).id;
    const without = (await dutchCustomer(own.ctx, { companyName: 'Zonder adres' })).id;
    expect(await listOverdueInvoices(own.ctx)).toEqual({ items: [], totalCents: 0, lastTransactionDate: null, unprocessedCount: 0 });
    const older = await finalInvoice(own.ctx, with_, { invoiceDate: addDays(today(), -90) });
    const newer = await finalInvoice(own.ctx, without, { invoiceDate: OLD, amountCents: 5000 });
    await finalInvoice(own.ctx, with_, { invoiceDate: today() });
    // Due today is not late.
    await finalInvoice(own.ctx, with_, { invoiceDate: addDays(today(), -14) });
    const credited = await finalInvoice(own.ctx, with_, { invoiceDate: OLD });
    await finalizeSalesInvoice(own.ctx, { id: (await createCreditNoteDraft(own.ctx, { invoiceId: credited.id, invoiceDate: OLD })).id });
    balance = 100_000;
    await pay(own.ctx, [older.id], 2100);
    await importBankFile(own.ctx, { filename: 'ing.csv', bytes: ingCsv(IBAN, [{ date: today(), amountCents: 700, name: 'Onbekend' }], balance) });
    await send(own.ctx, older.id, 'reminder');
    const list = await listOverdueInvoices(own.ctx);
    expect(list).toMatchObject({ totalCents: 10000 + 6050, lastTransactionDate: today(), unprocessedCount: 1 });
    expect(list.items).toMatchObject([
      { id: older.id, openCents: 10000, daysOverdue: 76, hasAddress: true, nextReminder: 'reminder_second', lastReminder: { kind: 'reminder_first', status: 'sent' } },
      { id: newer.id, openCents: 6050, daysOverdue: 46, hasAddress: false, nextReminder: 'reminder_first', lastReminder: null },
    ]);
  });

  it('reminds of an imported invoice without a PDF, and says so', async () => {
    const own = await createTenant('Import');
    await completeSeller(own.ctx, 'Import');
    await importAuditfile(own.ctx, miniXaf({ txs: [{ date: '2025-04-10', lines: [['1300', 10000, 'A'], ['8000', -10000]] }] }), 'open.xaf');
    const invoice = (await listSalesInvoices(own.ctx, {})).items.find((i) => i.isImported)!;
    await expect(previewInvoiceEmail(own.ctx, { invoiceId: invoice.id, kind: 'invoice' })).rejects.toThrow(/geen pdf/);
    const preview = await previewInvoiceEmail(own.ctx, { invoiceId: invoice.id, kind: 'reminder' });
    expect(preview).toMatchObject({ attachment: null, recipient: '', warnings: [expect.stringMatching(/geïmporteerd.*geen pdf/)] });
    expect(await send(own.ctx, invoice.id, 'reminder', { recipient: 'a@example.com' })).toMatchObject({ status: 'sent' });
    expect(readMail(mail.received[0]!.raw).attachments).toEqual([]);
    expect((await getSalesInvoiceWithEmails(own.ctx, invoice.id)).emails[0]).toMatchObject({ hasAttachment: false });
  });
});

describe('payment confirmations', () => {
  it('is offered after a payment from the bank, once, without attachment', async () => {
    const invoice = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    expect(await offerPaymentConfirmations(T.ctx, [invoice.id])).toEqual([]);
    const other = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    const t = await pay(T.ctx, [invoice.id, other.id], 24200);
    expect((await offerPaymentConfirmations(T.ctx, [other.id, invoice.id])).map((o) => o.number).sort()).toEqual([invoice.number, other.number].sort());
    expect((await getInvoiceEmailOptions(T.ctx, invoice.id)).kinds).toEqual(['invoice', 'payment_confirmation']);
    expect(await send(T.ctx, invoice.id, 'payment_confirmation')).toMatchObject({ status: 'sent' });
    const received = readMail(mail.received[0]!.raw);
    expect(received.attachments).toEqual([]);
    expect(received.text).toContain('betaling');
    expect((await offerPaymentConfirmations(T.ctx, [other.id, invoice.id])).map((o) => o.id)).toEqual([other.id]);
    await reverseBankBooking(T.ctx, { id: t });
    await expect(previewInvoiceEmail(T.ctx, { invoiceId: other.id, kind: 'payment_confirmation' })).rejects.toThrow(/niet met een betaling/);
  });

  it('is offered after a manual entry with cash, and not after a write-off', async () => {
    const book = async (invoiceId: string, account: string) => {
      const entry = await createManualEntryDraft(T.ctx, {
        date: today(),
        description: 'Afgehandeld',
        lines: [
          { ledgerAccountId: await accountId(T.administrationId, account), amountCents: 12100 },
          { ledgerAccountId: await accountId(T.administrationId, '1100'), amountCents: -12100, salesInvoiceId: invoiceId },
        ],
      });
      await postManualEntry(T.ctx, { id: entry.id });
    };
    const paid = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    await book(paid.id, '1090');
    const writtenOff = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    await book(writtenOff.id, '4900');
    expect((await getSalesInvoice(T.ctx, writtenOff.id)).paid).toBe(true);
    expect(await offerPaymentConfirmations(T.ctx, [paid.id, writtenOff.id])).toEqual([{ id: paid.id, number: paid.number }]);
    await expect(previewInvoiceEmail(T.ctx, { invoiceId: writtenOff.id, kind: 'payment_confirmation' })).rejects.toThrow(/niet met een betaling/);
  });

  it('counts a payment with a small difference written off, not a partial payment', async () => {
    const invoice = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    await pay(T.ctx, [invoice.id], 12000, { difference: 'payment_difference', differenceCents: -100 });
    const part = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    await pay(T.ctx, [part.id], 12000);
    expect((await offerPaymentConfirmations(T.ctx, [invoice.id, part.id])).map((o) => o.id)).toEqual([invoice.id]);
  });
});

describe('texts', () => {
  it('saves an own text, uses it and restores the default', async () => {
    const texts = await listEmailTexts(T.ctx);
    expect(texts).toHaveLength(6);
    expect(texts.every((t) => t.isDefault)).toBe(true);
    expect(await updateEmailText(T.ctx, { kind: 'invoice', subject: ' Rekening {factuurnummer} ', body: 'Dag {klant},\r\ntot {vervaldatum}.\n' })).toMatchObject({ isDefault: false, subject: 'Rekening {factuurnummer}', body: 'Dag {klant},\ntot {vervaldatum}.' });
    await updateEmailText(T.ctx, { kind: 'invoice', subject: 'Rekening {factuurnummer}', body: 'Tweede versie' });
    expect((await listEmailTexts(T.ctx)).filter((t) => !t.isDefault)).toMatchObject([{ kind: 'invoice', body: 'Tweede versie' }]);
    const invoice = await finalInvoice(T.ctx, customer);
    expect((await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' })).subject).toBe(`Rekening ${invoice.number}`);
    expect(await restoreEmailText(T.ctx, { kind: 'invoice' })).toMatchObject({ isDefault: true, ...DEFAULT_EMAIL_TEXTS.nl.invoice });
    expect((await asOwner('select 1 from email_texts where administration_id = $1', [T.administrationId])).rows).toEqual([]);
    await restoreEmailText(T.ctx, { kind: 'invoice' });
  });

  it('refuses unknown and unfit placeholders', async () => {
    await expect(updateEmailText(T.ctx, { kind: 'invoice', subject: '{factuurnumer}', body: 'x' })).rejects.toThrow('Onbekend invulveld: {factuurnumer}.');
    await expect(updateEmailText(T.ctx, { kind: 'payment_confirmation', subject: 'x', body: '{dagen_te_laat}' })).rejects.toThrow(/past niet bij deze e-mail/);
    expect((await listEmailTexts(T.ctx)).every((t) => t.isDefault)).toBe(true);
  });

  it('warns about a value that is missing and does not send its placeholder', async () => {
    const own = await createTenant('Zonder iban');
    await completeSeller(own.ctx, 'Zonder');
    const invoice = await finalInvoice(own.ctx, (await dutchCustomer(own.ctx)).id);
    await updateAdministration(own.ctx, { iban: null, email: null });
    const p = await previewInvoiceEmail(own.ctx, { invoiceId: invoice.id, kind: 'invoice' });
    expect(p).toMatchObject({ recipient: '', replyTo: null });
    expect(p.warnings).toEqual([expect.stringContaining('{iban}'), expect.stringContaining('post@example.com')]);
    const go = (body: string) => sendInvoiceEmail(own.ctx, { invoiceId: invoice.id, kind: 'invoice', recipient: 'a@example.com', subject: p.subject, body, sequenceNo: p.sequenceNo, openCents: p.openCents });
    await expect(go(p.body)).rejects.toThrow(/staat nog \{iban\}/);
    expect(mail.received).toHaveLength(0);
    expect((await getInvoiceEmailOptions(own.ctx, invoice.id)).history).toEqual([]);
    expect((await go('Zonder rekeningnummer.')).status).toBe('sent');
  });
});

describe('setup, test email and limits', () => {
  it('sends a test email to the address of the user', async () => {
    const [user] = (await asOwner<{ email: string }>('select email from auth.users where id = $1', [T.userId])).rows;
    expect(await sendTestEmail(T.ctx)).toEqual({ recipient: user!.email, status: 'sent', failure: null });
    expect(mail.received).toMatchObject([{ to: [user!.email] }]);
    expect((await asOwner('select 1 from invoice_emails where recipient = $1', [user!.email])).rows).toEqual([]);
  });

  it('changes nothing while email is off, and says what is wrong when the settings are invalid', async () => {
    const invoice = await finalInvoice(T.ctx, customer, { invoiceDate: OLD });
    for (const [transport, state] of [['', 'off'], ['geheim', 'invalid']] as const) {
      vi.stubEnv('MAIL_TRANSPORT', transport);
      const status = await getEmailStatus();
      expect(status.state).toBe(state);
      expect(JSON.stringify(status)).not.toContain('geheim');
      expect((await getInvoiceEmailOptions(T.ctx, invoice.id)).kinds).toEqual([]);
      expect(await offerPaymentConfirmations(T.ctx, [invoice.id])).toEqual([]);
      await expect(previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' })).rejects.toSatisfy(refused('validation'));
      await expect(sendTestEmail(T.ctx)).rejects.toSatisfy(refused('validation'));
      expect((await listOverdueInvoices(T.ctx)).items.map((i) => i.id)).toContain(invoice.id);
    }
  });

  it('is refused for a lower role and through MCP', async () => {
    const invoice = await finalInvoice(T.ctx, customer);
    for (const role of ['preparer', 'viewer'] as const) {
      const p = await addPerson(T.administrationId, role);
      await expect(previewInvoiceEmail(p.ctx, { invoiceId: invoice.id, kind: 'invoice' })).rejects.toSatisfy(refused('forbidden'));
      await expect(sendInvoiceEmail(p.ctx, { invoiceId: invoice.id, kind: 'invoice', recipient: 'a@example.com', subject: 'x', body: 'x', sequenceNo: 1, openCents: 12100 })).rejects.toSatisfy(refused('forbidden'));
      expect((await getInvoiceEmailOptions(p.ctx, invoice.id)).kinds).toEqual([]);
    }
    const mcp: Ctx = { ...T.ctx, source: 'mcp', scopes: ['read', 'write'] };
    for (const call of [() => send(mcp, invoice.id, 'invoice'), () => sendTestEmail(mcp), () => updateEmailText(mcp, { kind: 'invoice', subject: 'x', body: 'x' }), () => restoreEmailText(mcp, { kind: 'invoice' })]) await expect(call()).rejects.toSatisfy(refused('forbidden'));
    expect(mail.received).toHaveLength(0);
  });

  it('stops after too many emails', async () => {
    setRateLimitsForTests(true);
    for (let i = 0; i < 10; i++) await sendTestEmail(T.ctx);
    await expect(sendTestEmail(T.ctx)).rejects.toSatisfy(refused('rate_limited'));
    expect(mail.received).toHaveLength(10);
  });
});

describe('the database', () => {
  let A: Tenant;
  let B: Tenant;
  let invoiceA: string;
  let invoiceB: string;
  let pdfB: string;
  const inA = (sql: string, values: unknown[] = []) => inAppTransaction({ userId: A.userId, administrationId: A.administrationId }, async (c) => void (await c.query(sql, values)));
  const insert = (administrationId: string, invoiceId: string, o: { kind?: string; status?: string; document?: string | null; no?: number; recipient?: string } = {}): [string, unknown[]] =>
    [
      `insert into invoice_emails (administration_id, sales_invoice_id, sequence_no, kind, language, recipient, subject, body, document_id, open_cents, created_by_user_id, status) values ($1, $2, $3, $4, 'nl', $5, 'x', 'x', $6, 0, 'u', $7)`,
      [administrationId, invoiceId, o.no ?? 50, o.kind ?? 'invoice', o.recipient ?? 'a@example.com', o.document ?? null, o.status ?? 'sending'],
    ];

  beforeAll(async () => {
    A = await createTenant('Mail A');
    B = await createTenant('Mail B');
    for (const t of [A, B]) await completeSeller(t.ctx, 'X');
    invoiceA = (await finalInvoice(A.ctx, (await dutchCustomer(A.ctx, { email: 'a@example.com' })).id, { invoiceDate: OLD })).id;
    invoiceB = (await finalInvoice(B.ctx, (await dutchCustomer(B.ctx, { email: 'b@example.com' })).id, { invoiceDate: OLD })).id;
    pdfB = (await getSalesInvoicePdf(B.ctx, invoiceB)).documentId!;
  });

  it('keeps emails and texts of one administration from another', async () => {
    await send(B.ctx, invoiceB, 'invoice');
    await updateEmailText(B.ctx, { kind: 'invoice', subject: 'Van B', body: 'Van B' });
    const snapshot = () => asOwner(`select to_jsonb(e) as row from invoice_emails e where administration_id = $1 union all select to_jsonb(t) from email_texts t where administration_id = $1`, [B.administrationId]).then((r) => r.rows);
    const before = await snapshot();
    expect(before).toHaveLength(2);
    const claiming: Ctx = { ...A.ctx, administrationId: B.administrationId };
    for (const call of [
      () => getInvoiceEmailOptions(A.ctx, invoiceB),
      () => previewInvoiceEmail(A.ctx, { invoiceId: invoiceB, kind: 'invoice' }),
      () => sendInvoiceEmail(A.ctx, { invoiceId: invoiceB, kind: 'invoice', recipient: 'a@example.com', subject: 'x', body: 'x', sequenceNo: 2, openCents: 12100 }),
    ]) await expect(call()).rejects.toSatisfy(refused('not_found'));
    for (const call of [() => listEmailTexts(claiming), () => listOverdueInvoices(claiming), () => sendTestEmail(claiming), () => updateEmailText(claiming, { kind: 'invoice', subject: 'x', body: 'x' }), () => offerPaymentConfirmations(claiming, [invoiceB])]) {
      await expect(call()).rejects.toSatisfy(refused('forbidden'));
    }
    expect(await offerPaymentConfirmations(A.ctx, [invoiceB])).toEqual([]);
    expect((await listEmailTexts(A.ctx)).every((t) => t.isDefault)).toBe(true);
    expect((await listOverdueInvoices(A.ctx)).items.map((i) => i.id)).toEqual([invoiceA]);
    // The same as raw queries of the app role.
    await inAppTransaction({ userId: A.userId, administrationId: A.administrationId }, async (c) => {
      expect((await c.query('select 1 from invoice_emails')).rows).toEqual([]);
      expect((await c.query('select 1 from email_texts')).rows).toEqual([]);
      expect((await c.query(`update email_texts set body = 'x'`)).rowCount).toBe(0);
      expect((await c.query(`delete from email_texts`)).rowCount).toBe(0);
      expect((await c.query(`update invoice_emails set status = 'failed'`)).rowCount).toBe(0);
    });
    expect((await inA(...insert(B.administrationId, invoiceB, { document: pdfB })))?.message).toMatch(/row-level security|final document/);
    expect((await inA(...insert(A.administrationId, invoiceB, { document: pdfB })))?.message).toMatch(/final document/);
    expect((await inA(`insert into email_texts (administration_id, kind, language, subject, body) values ($1, 'invoice', 'nl', 'x', 'x')`, [B.administrationId]))?.message).toMatch(/row-level security/);
    expect(await snapshot()).toEqual(before);
  });

  it('gives an email one result and allows no other change', async () => {
    const pdf = (await getSalesInvoicePdf(A.ctx, invoiceA)).documentId!;
    const go = (o: Parameters<typeof insert>[2]) => inA(...insert(A.administrationId, invoiceA, o));
    expect((await go({ status: 'sent', document: pdf }))?.message).toMatch(/starts as sending/);
    expect((await go({}))?.message).toMatch(/attachment/);
    expect((await go({ kind: 'payment_confirmation', document: pdf }))?.message).toMatch(/attachment/);
    expect((await go({ kind: 'credit_note', document: pdf }))?.message).toMatch(/of its kind/);
    expect((await go({ document: pdf, recipient: 'a@example.com b@example.com' }))?.message).toMatch(/recipient_check/);
    expect(await go({ document: pdf })).toBeUndefined();
    // One at a time, whatever the app does.
    expect((await go({ document: pdf, no: 51 }))?.message).toMatch(/one_sending/);
    expect((await inA(`update invoice_emails set recipient = 'c@example.com'`))?.message).toMatch(/fixed|cannot be changed/);
    expect((await inA(`update invoice_emails set status = 'sent', finished_at = now(), body = 'anders'`))?.message).toMatch(/cannot be changed/);
    expect((await inA(`update invoice_emails set status = 'sent'`))?.message).toMatch(/status_fields_check/);
    expect(await inA(`update invoice_emails set status = 'unknown', failure = 'interrupted', finished_at = now()`)).toBeUndefined();
    for (const status of ['sent', 'failed', 'sending']) expect((await inA(`update invoice_emails set status = $1, failure = null, finished_at = now()`, [status]))?.message, status).toMatch(/is fixed/);
    expect((await go({ document: pdf }))?.message).toMatch(/sequence_key/);
    expect((await inA('delete from invoice_emails'))?.message).toMatch(/permission denied/);
    await expect(asOwner('delete from invoice_emails where administration_id = $1', [A.administrationId])).rejects.toThrow(/cannot be deleted/);
  });

  it('keeps addresses, text and password out of the log', () => {
    expect(JSON.stringify([log.mock.calls, errors.mock.calls])).not.toMatch(/@example|Beste|s3cret/);
  });
});

it('does not need the address of the contact to be right', async () => {
  const other = (await dutchCustomer(T.ctx, { companyName: 'Leeg' })).id;
  const invoice = await finalInvoice(T.ctx, other);
  await expect(send(T.ctx, invoice.id, 'invoice')).rejects.toThrow(/geldig e-mailadres/);
  await updateContact(T.ctx, { id: other, email: 'nieuw@example.com' });
  expect(await send(T.ctx, invoice.id, 'invoice')).toMatchObject({ status: 'sent' });
});
