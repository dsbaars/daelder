import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type DebtorsBooking,
  EMAIL_FAILURE_TEXTS,
  EMAIL_KINDS,
  EMAIL_KIND_NAMES,
  EMAIL_LANGUAGES,
  type EmailKind,
  type EmailStatus,
  type EmailText,
  type EmailValues,
  REMINDER_KINDS,
  type ReminderKind,
  emailRefusal,
  emailTextErrors,
  fillEmailText,
  isEmailAddress,
  isReminder,
  nextReminder,
  normalizeEmailText,
  settledByPayment,
  shownStatus,
} from '@/core/invoice-email';
import { formatEuro } from '@/core/money';
import { daysOverdue } from '@/core/reports';
import type { AccountType } from '@/core/seed-data';
import { today } from '@/core/today';
import { contacts, invoiceEmails, journalEntries, journalLines, ledgerAccounts, salesInvoices } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { mailSetup } from '@/lib/mail/config';
import { sendMail } from '@/lib/mail/send';
import { type Ctx, ServiceError, notFound } from './context';
import { limitEmails, loadEmailText, loadSender, refuseMcp, requireMailConfig } from './email-settings';
import { type InvoiceEmailWithText, loadInvoiceEmails } from './invoice-email-history';
import { can } from './permissions';
import { loadOverdueSales } from './reports';
import { mutate, parseInput, read, requirePermission } from './run';
import { type SalesInvoice, getSalesInvoicePdf, invoicePdfFilename, loadInvoice } from './sales-invoices';

/**
 * Emailing a final invoice or credit note, a payment reminder or a payment confirmation (B170-B178). The user sees
 * the email before it goes out. It is saved as "sending" and committed, sent outside the transaction, and then
 * marked as sent, failed or unknown; nothing is ever sent again by itself. What is open and overdue comes from the
 * journal, through the same functions as the invoice and the open items.
 */

const LANGUAGE = EMAIL_LANGUAGES[0];

// ===== What fits this invoice =====

/** Every booking on Debtors for these invoices, with the other lines of its entry. */
async function debtorsBookings(tx: Tx, ctx: Ctx, invoiceIds: string[]): Promise<Map<string, DebtorsBooking[]>> {
  const out = new Map<string, DebtorsBooking[]>();
  if (invoiceIds.length === 0) return out;
  const entryIds = tx
    .select({ id: journalLines.entryId })
    .from(journalLines)
    .where(and(eq(journalLines.administrationId, ctx.administrationId), inArray(journalLines.salesInvoiceId, invoiceIds)));
  const rows = await tx
    .select({
      entryId: journalLines.entryId,
      entryNo: journalEntries.entryNo,
      sourceType: journalEntries.sourceType,
      reversed: sql<boolean>`(${journalEntries.reversesEntryId} is not null or exists (select 1 from journal_entries r where r.administration_id = ${journalEntries.administrationId} and r.reverses_entry_id = ${journalEntries.id}))`,
      salesInvoiceId: journalLines.salesInvoiceId,
      accountType: ledgerAccounts.type,
      systemRole: ledgerAccounts.systemRole,
      amountCents: journalLines.amountCents,
    })
    .from(journalLines)
    .innerJoin(journalEntries, and(eq(journalEntries.administrationId, journalLines.administrationId), eq(journalEntries.id, journalLines.entryId)))
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
    .where(and(eq(journalLines.administrationId, ctx.administrationId), inArray(journalLines.entryId, entryIds)));
  const entries = new Map<string, typeof rows>();
  for (const r of rows) entries.set(r.entryId, [...(entries.get(r.entryId) ?? []), r]);
  for (const id of invoiceIds) {
    const bookings: DebtorsBooking[] = [];
    for (const lines of entries.values()) {
      const own = lines.filter((l) => l.salesInvoiceId === id && l.systemRole === 'debtors');
      if (own.length === 0) continue;
      bookings.push({
        entryNo: lines[0]!.entryNo,
        sourceType: lines[0]!.sourceType,
        reversed: lines[0]!.reversed,
        debtorsCents: own.reduce((a, l) => a + l.amountCents, 0),
        otherLines: lines.filter((l) => !own.includes(l)).map((l) => ({ accountType: l.accountType as AccountType, systemRole: l.systemRole, amountCents: l.amountCents })),
      });
    }
    out.set(id, bookings);
  }
  return out;
}

async function refusals(tx: Tx, ctx: Ctx, invoice: SalesInvoice): Promise<(kind: EmailKind) => string | null> {
  const settled = invoice.openCents === 0 && settledByPayment(0, (await debtorsBookings(tx, ctx, [invoice.id])).get(invoice.id) ?? []);
  return (kind) =>
    emailRefusal(kind, {
      documentKind: invoice.kind,
      final: invoice.status === 'final',
      isImported: invoice.isImported,
      openCents: invoice.openCents ?? 0,
      daysOverdue: daysOverdue(invoice.dueDate, today()),
      settledByPayment: settled,
    });
}

const isSent = (e: { status: EmailStatus }) => e.status === 'sent';

export interface InvoiceEmailOptions {
  /** The emails that fit this invoice now; empty when email is off or the role does not allow it. */
  kinds: EmailKind[];
  /** The reminder after the last one that was sent. */
  nextReminder: ReminderKind;
  history: InvoiceEmailWithText[];
}

/** For the screen of an invoice: what was sent, and what can be sent. */
export async function getInvoiceEmailOptions(ctx: Ctx, invoiceId: string): Promise<InvoiceEmailOptions> {
  const id = parseInput(z.uuid(), invoiceId);
  const available = (await mailSetup()).state === 'ok';
  return read(ctx, async (tx, { role }) => {
    const invoice = await loadInvoice(tx, ctx, id);
    const history = await loadInvoiceEmails(tx, ctx, id);
    const refusal = available && can(role, 'invoice_email.send') ? await refusals(tx, ctx, invoice) : null;
    return { kinds: refusal ? EMAIL_KINDS.filter((k) => refusal(k) === null) : [], nextReminder: nextReminder(history.filter(isSent).map((e) => e.kind)), history };
  });
}

/** Of these invoices, the ones a payment has just settled and that got no confirmation yet. Empty when email is off. */
export async function offerPaymentConfirmations(ctx: Ctx, invoiceIds: string[]): Promise<{ id: string; number: string }[]> {
  const ids = parseInput(z.array(z.uuid()).max(500), [...new Set(invoiceIds)]);
  if (ids.length === 0 || (await mailSetup()).state !== 'ok') return [];
  return read(ctx, async (tx, { role }) => {
    if (!can(role, 'invoice_email.send')) return [];
    const bookings = await debtorsBookings(tx, ctx, ids);
    const confirmed = await tx
      .select({ id: invoiceEmails.salesInvoiceId })
      .from(invoiceEmails)
      .where(and(eq(invoiceEmails.administrationId, ctx.administrationId), inArray(invoiceEmails.salesInvoiceId, ids), eq(invoiceEmails.kind, 'payment_confirmation'), sql`${invoiceEmails.status} <> 'failed'`));
    const skip = new Set(confirmed.map((c) => c.id));
    const out: { id: string; number: string }[] = [];
    for (const id of ids) {
      if (skip.has(id)) continue;
      const own = bookings.get(id) ?? [];
      if (!settledByPayment(own.reduce((a, b) => a + b.debtorsCents, 0), own)) continue;
      const [invoice] = await tx
        .select({ id: salesInvoices.id, number: salesInvoices.number })
        .from(salesInvoices)
        .where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, id), eq(salesInvoices.kind, 'invoice'), eq(salesInvoices.status, 'final')));
      if (invoice?.number) out.push({ id: invoice.id, number: invoice.number });
    }
    return out;
  });
}

// ===== Look before sending =====

export interface InvoiceEmailPreview extends EmailText {
  invoiceId: string;
  number: string;
  customerName: string;
  kind: EmailKind;
  /** The kinds the user can choose instead. */
  kinds: EmailKind[];
  suggestedKind: EmailKind;
  recipient: string;
  from: string;
  fromName: string;
  replyTo: string | null;
  attachment: string | null;
  warnings: string[];
  /** Goes back with sendInvoiceEmail: refuses when something was sent or paid in between. */
  sequenceNo: number;
  openCents: number;
}

const previewInput = z.object({ invoiceId: z.uuid(), kind: z.union([z.enum(EMAIL_KINDS), z.literal('reminder')]) }).strict();

const MOMENT = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });

/** What the placeholders stand for in an email about this invoice, with its sender and the address of the customer. */
async function loadValues(tx: Tx, ctx: Ctx, invoice: SalesInvoice) {
  const [contact] = await tx
    .select({ email: contacts.email, attention: contacts.attention })
    .from(contacts)
    .where(and(eq(contacts.administrationId, ctx.administrationId), eq(contacts.id, invoice.contactId)));
  if (!contact) throw notFound('Contact');
  const sender = await loadSender(tx, ctx);
  const values: EmailValues = {
    contactPerson: contact.attention,
    customerName: invoice.contactName,
    invoiceNumber: invoice.number!,
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    totalCents: invoice.totalCents,
    openCents: invoice.openCents ?? 0,
    daysOverdue: daysOverdue(invoice.dueDate, today()),
    iban: sender.iban,
    companyName: sender.name,
  };
  return { values, sender, email: contact.email };
}

/** The email as it would go out, with the text of the administration filled in. `reminder` is the next reminder. */
export async function previewInvoiceEmail(ctx: Ctx, input: z.input<typeof previewInput>): Promise<InvoiceEmailPreview> {
  refuseMcp(ctx);
  const data = parseInput(previewInput, input);
  await requirePermission(ctx, 'invoice_email.send');
  const config = await requireMailConfig();
  return read(ctx, async (tx) => {
    const invoice = await loadInvoice(tx, ctx, data.invoiceId);
    const history = await loadInvoiceEmails(tx, ctx, invoice.id);
    const next = nextReminder(history.filter(isSent).map((e) => e.kind));
    const kind = data.kind === 'reminder' ? next : data.kind;
    const refusal = await refusals(tx, ctx, invoice);
    const refused = refusal(kind);
    if (refused) throw new ServiceError('validation', refused);
    const { values, sender, email } = await loadValues(tx, ctx, invoice);
    const text = fillEmailText(kind, await loadEmailText(tx, ctx, kind), values);
    const warnings: string[] = [];
    const last = history[0];
    if (last?.status === 'unknown') warnings.push(`Van de vorige e-mail (${MOMENT.format(new Date(last.createdAt))}) is niet bekend of die is verstuurd. Vraag het na of kijk bij je mailserver: als je opnieuw verstuurt, kan de klant hem dubbel krijgen.`);
    if (last?.status === 'sending') warnings.push('Er wordt op dit moment al een e-mail over dit stuk verstuurd.');
    const same = history.find((e) => e.kind === kind && isSent(e));
    if (same) warnings.push(`Deze e-mail is al verstuurd op ${MOMENT.format(new Date(same.createdAt))} naar ${same.recipient}.`);
    if (text.open.length > 0) warnings.push(`Er is geen waarde voor ${text.open.map((n) => `{${n}}`).join(', ')}. Vul die aan bij de bedrijfsgegevens of pas de tekst hieronder aan.`);
    if (!sender.replyTo) warnings.push(`Bij de bedrijfsgegevens staat geen e-mailadres. Antwoorden van de klant gaan daarom naar ${config.from}.`);
    if (invoice.isImported) warnings.push('Deze factuur is geïmporteerd: er gaat geen pdf mee, en de vervaldatum is bij het importeren berekend met de betaaltermijn. Controleer die datum.');
    return {
      invoiceId: invoice.id,
      number: invoice.number!,
      customerName: invoice.contactName,
      kind,
      kinds: isReminder(kind) ? [...REMINDER_KINDS] : [kind],
      suggestedKind: isReminder(kind) ? next : kind,
      recipient: email ?? '',
      from: config.from,
      fromName: sender.name,
      replyTo: sender.replyTo,
      attachment: hasAttachment(kind, invoice) ? invoicePdfFilename(invoice) : null,
      warnings,
      sequenceNo: (last?.sequenceNo ?? 0) + 1,
      openCents: invoice.openCents ?? 0,
      subject: text.subject,
      body: text.body,
    };
  });
}

const hasAttachment = (kind: EmailKind, invoice: { isImported: boolean }) => kind !== 'payment_confirmation' && !invoice.isImported;

// ===== Sending =====

export const sendInvoiceEmailInput = z
  .object({
    invoiceId: z.uuid(),
    kind: z.enum(EMAIL_KINDS),
    recipient: z.string().trim(),
    subject: z.string(),
    body: z.string(),
    /** From the preview: the number this email gets, and what was open. */
    sequenceNo: z.number().int().min(1),
    openCents: z.number().int(),
  })
  .strict();

export interface SendInvoiceEmailResult {
  status: Exclude<EmailStatus, 'sending'>;
  failure: string | null;
  /** For another try with the same text. */
  nextSequenceNo: number;
}

export async function sendInvoiceEmail(ctx: Ctx, input: z.input<typeof sendInvoiceEmailInput>): Promise<SendInvoiceEmailResult> {
  refuseMcp(ctx);
  const data = parseInput(sendInvoiceEmailInput, input);
  await requirePermission(ctx, 'invoice_email.send');
  const config = await requireMailConfig();
  const text = normalizeEmailText(data);
  const errors = [...(isEmailAddress(data.recipient) ? [] : ['Vul één geldig e-mailadres in als ontvanger.']), ...emailTextErrors(text)];
  if (errors.length > 0) throw new ServiceError('validation', errors.join(' '));

  // Before the email is saved: making the PDF can take a moment and can fail.
  const checked = await read(ctx, async (tx) => {
    const invoice = await loadInvoice(tx, ctx, data.invoiceId);
    const refused = (await refusals(tx, ctx, invoice))(data.kind);
    return { invoice, refused, open: refused ? [] : fillEmailText(data.kind, text, (await loadValues(tx, ctx, invoice)).values).open };
  });
  if (checked.refused) throw new ServiceError('validation', checked.refused);
  // Otherwise the customer would read "{iban}".
  if (checked.open.length > 0) throw new ServiceError('validation', `In de e-mail staat nog ${checked.open.map((n) => `{${n}}`).join(' en ')} en daar is geen waarde voor. Haal het weg, of vul het aan bij de bedrijfsgegevens en open de e-mail opnieuw.`);
  const pdf = hasAttachment(data.kind, checked.invoice) ? await getSalesInvoicePdf(ctx, data.invoiceId) : null;
  limitEmails('emailUser', ctx.userId);
  limitEmails('emailDay', ctx.administrationId);

  const { id, number, sender } = await mutate(ctx, { action: 'invoice_email.send', entityType: 'sales_invoice', input: data }, async (tx) => {
    // Whoever books a payment or sends another email about this invoice waits, or is seen here.
    await tx.select({ id: salesInvoices.id }).from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), eq(salesInvoices.id, data.invoiceId))).for('update');
    const invoice = await loadInvoice(tx, ctx, data.invoiceId);
    const refused = (await refusals(tx, ctx, invoice))(data.kind);
    if (refused) throw new ServiceError('validation', refused);
    if (invoice.openCents !== data.openCents) {
      throw new ServiceError('conflict', `Het openstaande bedrag is intussen ${formatEuro(invoice.openCents ?? 0)} in plaats van ${formatEuro(data.openCents)}. Open de e-mail opnieuw en controleer de tekst.`);
    }
    const [last] = await tx
      .select({ id: invoiceEmails.id, sequenceNo: invoiceEmails.sequenceNo, status: invoiceEmails.status, createdAt: invoiceEmails.createdAt })
      .from(invoiceEmails)
      .where(and(eq(invoiceEmails.administrationId, ctx.administrationId), eq(invoiceEmails.salesInvoiceId, invoice.id)))
      .orderBy(sql`${invoiceEmails.sequenceNo} desc`)
      .limit(1);
    if (last && shownStatus(last.status as EmailStatus, last.createdAt, new Date()) === 'sending') throw new ServiceError('conflict', 'Er wordt op dit moment al een e-mail over dit stuk verstuurd.');
    if ((last?.sequenceNo ?? 0) + 1 !== data.sequenceNo) throw new ServiceError('conflict', 'Er is intussen al een e-mail over dit stuk verstuurd. Kijk eerst bij de factuur wat er is verstuurd.');
    // The app stopped during that one, long ago: what happened is not known and stays that way.
    if (last?.status === 'sending') await finish(tx, ctx, last.id, 'unknown', 'interrupted');
    const [row] = await tx
      .insert(invoiceEmails)
      .values({
        administrationId: ctx.administrationId,
        salesInvoiceId: invoice.id,
        sequenceNo: data.sequenceNo,
        kind: data.kind,
        language: LANGUAGE,
        recipient: data.recipient,
        ...text,
        documentId: pdf?.documentId ?? null,
        openCents: data.openCents,
        createdByUserId: ctx.userId,
      })
      .returning({ id: invoiceEmails.id });
    return {
      result: { id: row!.id, number: invoice.number!, sender: await loadSender(tx, ctx) },
      entityId: invoice.id,
      summary: { name: EMAIL_KIND_NAMES[data.kind], number: invoice.number, reason: 'versturen gestart', emailId: row!.id },
    };
  });

  const sent = await sendMail(config, { id, to: data.recipient, fromName: sender.name, replyTo: sender.replyTo, ...text, attachment: pdf });
  const failure = sent.status === 'sent' ? null : sent.failure;
  const nextSequenceNo = data.sequenceNo + 1;
  try {
    await mutate(ctx, { action: 'invoice_email.send', entityType: 'sales_invoice', input: { id } }, async (tx) => {
      await finish(tx, ctx, id, sent.status, failure);
      return { result: null, entityId: data.invoiceId, summary: { name: EMAIL_KIND_NAMES[data.kind], number, reason: STATUS_NAMES[sent.status], emailId: id } };
    });
  } catch (e) {
    // The email may be out, but the history cannot say so: it will show the result as unknown, so say the same here.
    console.error(`Could not save the result of email ${id}: ${e instanceof ServiceError ? e.code : e instanceof Error ? e.name : 'unknown error'}`);
    return { status: 'unknown', failure: 'Het resultaat kon niet worden bewaard.', nextSequenceNo };
  }
  return { status: sent.status, failure: failure ? EMAIL_FAILURE_TEXTS[failure] : null, nextSequenceNo };
}

const STATUS_NAMES = { sent: 'aangenomen door de mailserver', failed: 'mislukt', unknown: 'resultaat onbekend' } as const;

/** Only an email that is still being sent gets a result, once. */
async function finish(tx: Tx, ctx: Ctx, id: string, status: Exclude<EmailStatus, 'sending'>, failure: string | null): Promise<void> {
  await tx
    .update(invoiceEmails)
    .set({ status, failure, finishedAt: new Date() })
    .where(and(eq(invoiceEmails.administrationId, ctx.administrationId), eq(invoiceEmails.id, id), eq(invoiceEmails.status, 'sending')));
}

// ===== Reminders =====

export interface OverdueInvoice {
  id: string;
  number: string;
  customerName: string;
  hasAddress: boolean;
  dueDate: string;
  daysOverdue: number;
  openCents: number;
  nextReminder: ReminderKind;
  /** The last reminder, whatever came of it. */
  lastReminder: { kind: ReminderKind; status: EmailStatus; createdAt: string } | null;
}

export interface OverdueInvoices {
  items: OverdueInvoice[];
  totalCents: number;
  /** Until when payments are known: the date of the last imported transaction. */
  lastTransactionDate: string | null;
  /** Imported transactions that are not booked yet: a payment may be among them. */
  unprocessedCount: number;
}

/** Every overdue invoice with an open amount, the longest overdue first. */
export async function listOverdueInvoices(ctx: Ctx): Promise<OverdueInvoices> {
  return read(ctx, async (tx) => {
    const { items, lastTransactionDate, unprocessedCount } = await loadOverdueSales(tx, ctx);
    const ids = items.map((i) => i.documentId);
    const addresses = ids.length
      ? await tx
          .select({ id: salesInvoices.id, email: contacts.email })
          .from(salesInvoices)
          .innerJoin(contacts, and(eq(contacts.administrationId, salesInvoices.administrationId), eq(contacts.id, salesInvoices.contactId)))
          .where(and(eq(salesInvoices.administrationId, ctx.administrationId), inArray(salesInvoices.id, ids)))
      : [];
    const emails = ids.length
      ? await tx
          .select({ invoiceId: invoiceEmails.salesInvoiceId, kind: invoiceEmails.kind, status: invoiceEmails.status, createdAt: invoiceEmails.createdAt })
          .from(invoiceEmails)
          .where(and(eq(invoiceEmails.administrationId, ctx.administrationId), inArray(invoiceEmails.salesInvoiceId, ids), inArray(invoiceEmails.kind, [...REMINDER_KINDS])))
          .orderBy(invoiceEmails.sequenceNo)
      : [];
    const hasAddress = new Set(addresses.filter((a) => a.email).map((a) => a.id));
    return {
      items: items.map((i) => {
        const own = emails.filter((e) => e.invoiceId === i.documentId).map((e) => ({ kind: e.kind as ReminderKind, status: shownStatus(e.status as EmailStatus, e.createdAt, new Date()), createdAt: e.createdAt.toISOString() }));
        return {
          id: i.documentId,
          number: i.number ?? '',
          customerName: i.contactName ?? '',
          hasAddress: hasAddress.has(i.documentId),
          dueDate: i.dueDate!,
          daysOverdue: i.daysOverdue,
          openCents: i.openCents,
          nextReminder: nextReminder(own.filter(isSent).map((e) => e.kind)),
          lastReminder: own.at(-1) ?? null,
        };
      }),
      totalCents: items.reduce((a, i) => a + i.openCents, 0),
      lastTransactionDate,
      unprocessedCount,
    };
  });
}
