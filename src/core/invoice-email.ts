import { type FilledText, fillPlaceholders } from './fill-placeholders';
import { type Cents, formatEuro } from './money';
import { formatDateNl } from './sales-invoice';
import { type AccountType } from './seed-data';

/**
 * Emails about a final invoice or credit note (B170-B178): the kinds, their texts with placeholders, which email
 * fits an invoice, and what may go into a message. Sending itself is in src/lib/mail.
 */

export const EMAIL_KINDS = ['invoice', 'credit_note', 'reminder_first', 'reminder_second', 'reminder_final', 'payment_confirmation'] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

export const REMINDER_KINDS = ['reminder_first', 'reminder_second', 'reminder_final'] as const satisfies readonly EmailKind[];
export type ReminderKind = (typeof REMINDER_KINDS)[number];
export const isReminder = (kind: EmailKind): kind is ReminderKind => (REMINDER_KINDS as readonly string[]).includes(kind);

export const EMAIL_KIND_NAMES: Record<EmailKind, string> = {
  invoice: 'Factuur',
  credit_note: 'Creditfactuur',
  reminder_first: 'Eerste herinnering',
  reminder_second: 'Tweede herinnering',
  reminder_final: 'Laatste herinnering',
  payment_confirmation: 'Betaalbevestiging',
};

/** The language of a text. Stored with every text and email, so that others can be added (issue #40). */
export const EMAIL_LANGUAGES = ['nl'] as const;
export type EmailLanguage = (typeof EMAIL_LANGUAGES)[number];

// ===== Placeholders =====

export interface EmailValues {
  contactPerson: string | null;
  customerName: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string | null;
  totalCents: Cents;
  openCents: Cents;
  daysOverdue: number;
  iban: string | null;
  companyName: string;
}

const REMINDERS: readonly EmailKind[] = REMINDER_KINDS;

/** The only list of placeholders: its order is the order on the screen, `kinds` are the emails it fits. */
const PLACEHOLDERS: readonly { name: string; description: string; kinds: readonly EmailKind[]; value: (v: EmailValues) => string | null }[] = [
  { name: 'contactpersoon', description: 'De contactpersoon van de klant, of de naam van de klant als die er niet is', kinds: EMAIL_KINDS, value: (v) => v.contactPerson?.trim() || v.customerName },
  { name: 'klant', description: 'De naam van de klant', kinds: EMAIL_KINDS, value: (v) => v.customerName },
  { name: 'factuurnummer', description: 'Het nummer van de factuur of creditfactuur', kinds: EMAIL_KINDS, value: (v) => v.invoiceNumber },
  { name: 'factuurdatum', description: 'De factuurdatum', kinds: EMAIL_KINDS, value: (v) => formatDateNl(v.invoiceDate) },
  { name: 'vervaldatum', description: 'De datum waarop betaald moet zijn', kinds: ['invoice', ...REMINDERS], value: (v) => (v.dueDate ? formatDateNl(v.dueDate) : null) },
  { name: 'totaal', description: 'Het totaal van de factuur of creditfactuur', kinds: EMAIL_KINDS, value: (v) => formatEuro(v.totalCents) },
  { name: 'openstaand', description: 'Het bedrag dat nog openstaat', kinds: ['invoice', ...REMINDERS], value: (v) => formatEuro(v.openCents) },
  { name: 'dagen_te_laat', description: 'Het aantal dagen na de vervaldatum', kinds: REMINDERS, value: (v) => String(v.daysOverdue) },
  { name: 'iban', description: 'Je IBAN uit de bedrijfsgegevens', kinds: ['invoice', ...REMINDERS], value: (v) => v.iban },
  { name: 'bedrijfsnaam', description: 'De naam van je bedrijf', kinds: EMAIL_KINDS, value: (v) => v.companyName },
];

export function placeholdersFor(kind: EmailKind): { name: string; description: string }[] {
  return PLACEHOLDERS.filter((p) => p.kinds.includes(kind)).map(({ name, description }) => ({ name, description }));
}

/** Invented data for the example in the settings. */
export const EXAMPLE_VALUES: EmailValues = {
  contactPerson: 'J. Jansen',
  customerName: 'Voorbeeld BV',
  invoiceNumber: '2026-0001',
  invoiceDate: '2026-01-15',
  dueDate: '2026-02-14',
  totalCents: 121000,
  openCents: 121000,
  daysOverdue: 10,
  iban: 'NL91ABNA0417164300',
  companyName: 'Mijn Bedrijf',
};

function valuesFor(kind: EmailKind, v: EmailValues): Map<string, string | null> {
  return new Map(PLACEHOLDERS.filter((p) => p.kinds.includes(kind)).map((p) => [p.name, p.value(v)]));
}

export interface EmailText {
  subject: string;
  body: string;
}

/** The text of one email with its values filled in. `open` are the placeholders that have no value and stayed as typed. */
export function fillEmailText(kind: EmailKind, text: EmailText, v: EmailValues): EmailText & { open: string[] } {
  const values = valuesFor(kind, v);
  // A line break or other control character in a name must not end up in the subject, which is one line.
  const inSubject = new Map([...values].map(([name, value]) => [name, value === null ? null : oneLine(value)]));
  const subject = fillPlaceholders(text.subject, inSubject);
  const body = fillPlaceholders(text.body, values);
  return { subject: subject.text, body: cleanBody(body.text), open: [...new Set([...subject.open, ...body.open])] };
}

// ===== What may go into a message =====

export const MAX_SUBJECT = 200;
export const MAX_BODY = 5000;

/** Control characters, and the line and paragraph separators of Unicode. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RUN = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
// In the body tabs and line ends stay.
// eslint-disable-next-line no-control-regex
const CONTROL_BODY = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** One line without control characters, for a subject or the name of a sender. */
export const oneLine = (s: string): string => s.replace(CONTROL_RUN, ' ').trim();

const cleanBody = (s: string): string => s.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(CONTROL_BODY, '');

/**
 * One plain address. Narrower than the standard on purpose: one recipient, no name, no quotes, no line breaks and
 * nothing that a program could read as an option.
 */
const ADDRESS = /^(?=.{3,254}$)(?=[^@]{1,64}@)[A-Za-z0-9_+][A-Za-z0-9_+'&=~-]*(?:\.[A-Za-z0-9_+'&=~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/;
export const isEmailAddress = (s: string): boolean => ADDRESS.test(s);

const names = (list: readonly string[]) => list.map((n) => `{${n}}`).join(', ');

/** What is wrong with a subject and text, as sentences for the user; empty when they are fine. */
export function emailTextErrors(text: EmailText): string[] {
  const errors: string[] = [];
  if (text.subject.trim() === '') errors.push('Vul een onderwerp in.');
  else if (CONTROL.test(text.subject)) errors.push('Het onderwerp mag maar één regel zijn.');
  if (text.subject.length > MAX_SUBJECT) errors.push(`Het onderwerp mag maximaal ${MAX_SUBJECT} tekens zijn.`);
  if (text.body.trim() === '') errors.push('Vul een tekst in.');
  if (text.body.length > MAX_BODY) errors.push(`De tekst mag maximaal ${MAX_BODY} tekens zijn.`);
  return errors;
}

/** The same for a text in the settings, where every placeholder must exist and fit the kind of email. */
export function emailTemplateErrors(kind: EmailKind, text: EmailText): string[] {
  const values = valuesFor(kind, EXAMPLE_VALUES);
  const found: FilledText[] = [fillPlaceholders(text.subject, values), fillPlaceholders(text.body, values)];
  const refused = [...new Set(found.flatMap((f) => f.unknown))];
  const known = new Set(PLACEHOLDERS.map((p) => p.name));
  const unknown = refused.filter((n) => !known.has(n));
  const unfit = refused.filter((n) => known.has(n));
  return [
    ...emailTextErrors(text),
    ...(unknown.length ? [`Onbekend invulveld: ${names(unknown)}.`] : []),
    ...(unfit.length ? [`Dit invulveld past niet bij deze e-mail: ${names(unfit)}.`] : []),
  ];
}

/** The text as it is stored and sent: one kind of line end, no control characters. */
export const normalizeEmailText = (text: EmailText): EmailText => ({ subject: text.subject.trim(), body: cleanBody(text.body).trim() });

// ===== Default texts =====

const lines = (...l: string[]) => l.join('\n');

/** Reminders ask for the open amount only: no costs, interest or consequences (B176). */
export const DEFAULT_EMAIL_TEXTS: Record<EmailLanguage, Record<EmailKind, EmailText>> = {
  nl: {
    invoice: {
      subject: 'Factuur {factuurnummer} van {bedrijfsnaam}',
      body: lines(
        'Beste {contactpersoon},',
        '',
        'In de bijlage vind je factuur {factuurnummer} van {factuurdatum}, met een totaal van {totaal}.',
        '',
        'Wil je het bedrag uiterlijk {vervaldatum} overmaken naar {iban}, onder vermelding van het factuurnummer?',
        '',
        'Met vriendelijke groet,',
        '{bedrijfsnaam}',
      ),
    },
    credit_note: {
      subject: 'Creditfactuur {factuurnummer} van {bedrijfsnaam}',
      body: lines('Beste {contactpersoon},', '', 'In de bijlage vind je creditfactuur {factuurnummer} van {factuurdatum}, met een totaal van {totaal}.', '', 'Met vriendelijke groet,', '{bedrijfsnaam}'),
    },
    reminder_first: {
      subject: 'Herinnering: factuur {factuurnummer}',
      body: lines(
        'Beste {contactpersoon},',
        '',
        'Factuur {factuurnummer} van {factuurdatum} had uiterlijk {vervaldatum} betaald moeten zijn. Volgens onze administratie staat er nog {openstaand} open.',
        '',
        'Wil je dit bedrag overmaken naar {iban}, onder vermelding van het factuurnummer? Heb je al betaald, dan kun je deze e-mail als niet verzonden beschouwen.',
        '',
        'Met vriendelijke groet,',
        '{bedrijfsnaam}',
      ),
    },
    reminder_second: {
      subject: 'Tweede herinnering: factuur {factuurnummer}',
      body: lines(
        'Beste {contactpersoon},',
        '',
        'We stuurden je eerder een herinnering voor factuur {factuurnummer} van {factuurdatum}. De vervaldatum was {vervaldatum} en er staat volgens onze administratie nog {openstaand} open.',
        '',
        'Wil je dit bedrag overmaken naar {iban}, onder vermelding van het factuurnummer? Klopt er iets niet aan de factuur, laat het ons dan weten.',
        '',
        'Met vriendelijke groet,',
        '{bedrijfsnaam}',
      ),
    },
    reminder_final: {
      subject: 'Laatste herinnering: factuur {factuurnummer}',
      body: lines(
        'Beste {contactpersoon},',
        '',
        'Dit is de laatste herinnering voor factuur {factuurnummer} van {factuurdatum}. De vervaldatum was {vervaldatum} en er staat volgens onze administratie nog {openstaand} open.',
        '',
        'Wil je dit bedrag zo snel mogelijk overmaken naar {iban}, onder vermelding van het factuurnummer? Lukt dat niet, neem dan contact met ons op.',
        '',
        'Met vriendelijke groet,',
        '{bedrijfsnaam}',
      ),
    },
    payment_confirmation: {
      subject: 'Betaling ontvangen: factuur {factuurnummer}',
      body: lines('Beste {contactpersoon},', '', 'We hebben je betaling voor factuur {factuurnummer} van {factuurdatum} ontvangen. De factuur is daarmee voldaan. Bedankt!', '', 'Met vriendelijke groet,', '{bedrijfsnaam}'),
    },
  },
};

// ===== Which email fits =====

/** One booking on Debtors for an invoice, with what the entry it belongs to brought in. */
export interface DebtorsBooking {
  entryNo: number;
  sourceType: string;
  /** Balance change on Debtors for this invoice; negative is less open. */
  debtorsCents: Cents;
  /** The other lines of the entry. */
  otherLines: readonly { accountType: AccountType; systemRole: string | null; amountCents: Cents }[];
  /** This entry was reversed, or is itself a reversal. */
  reversed: boolean;
}

/** Where money comes in: a bank or cash account, or an account of the owner who received it. */
const MONEY_ROLES = new Set(['transfers', 'private_deposits', 'private_withdrawals', 'shareholder_current_account']);
const isMoneyAccount = (l: { accountType: AccountType; systemRole: string | null }) => (l.systemRole === null ? l.accountType === 'asset' : MONEY_ROLES.has(l.systemRole));

/**
 * Whether a payment settled the invoice (B175): nothing is open, and the last booking that lowered the open amount
 * brought in money. A credit note, a write-off and settling with another document bring in none.
 */
export function settledByPayment(openCents: Cents, bookings: readonly DebtorsBooking[]): boolean {
  if (openCents !== 0) return false;
  const last = bookings.filter((b) => !b.reversed && b.debtorsCents < 0).sort((a, b) => b.entryNo - a.entryNo)[0];
  if (!last || ['sales_invoice', 'opening_balance', 'ledger_import'].includes(last.sourceType)) return false;
  return last.otherLines.filter(isMoneyAccount).reduce((sum, l) => sum + l.amountCents, 0) > 0;
}

export interface EmailSubject {
  documentKind: 'invoice' | 'credit_note';
  final: boolean;
  isImported: boolean;
  openCents: Cents;
  daysOverdue: number;
  settledByPayment: boolean;
}

/** Why this email does not fit the invoice, as a sentence for the user; null when it does. */
export function emailRefusal(kind: EmailKind, s: EmailSubject): string | null {
  if (!s.final) return 'Maak de factuur eerst definitief.';
  if (kind === 'invoice' || kind === 'credit_note') {
    if (kind !== s.documentKind) return 'Deze soort e-mail past niet bij dit stuk.';
    return s.isImported ? 'Van een geïmporteerde factuur heeft Daelder geen pdf om te versturen.' : null;
  }
  if (s.documentKind !== 'invoice') return 'Deze soort e-mail past niet bij een creditfactuur.';
  if (isReminder(kind)) {
    if (s.openCents <= 0) return 'Op deze factuur staat niets meer open.';
    return s.daysOverdue > 0 ? null : 'De vervaldatum van deze factuur is nog niet voorbij.';
  }
  return s.settledByPayment ? null : 'Deze factuur is niet met een betaling voldaan.';
}

/** The reminder after the last one that was sent. An email that failed or whose result is unknown does not count. */
export function nextReminder(sent: readonly EmailKind[]): ReminderKind {
  const highest = Math.max(-1, ...sent.map((k) => (REMINDER_KINDS as readonly string[]).indexOf(k)));
  return REMINDER_KINDS[Math.min(highest + 1, REMINDER_KINDS.length - 1)]!;
}

// ===== The result of sending =====

/**
 * `sent`: the mail server accepted it, which is not the same as delivered. `failed`: certainly not accepted.
 * `unknown`: the connection or the app stopped before the answer came.
 */
export const EMAIL_STATUSES = ['sending', 'sent', 'failed', 'unknown'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

export const EMAIL_FAILURES = ['connection', 'tls', 'login', 'sender', 'recipient', 'message', 'program', 'interrupted'] as const;
export type EmailFailure = (typeof EMAIL_FAILURES)[number];

export const EMAIL_FAILURE_TEXTS: Record<EmailFailure, string> = {
  connection: 'De mailserver was niet bereikbaar.',
  tls: 'Er kon geen beveiligde verbinding met de mailserver worden gemaakt.',
  login: 'De mailserver accepteerde de gebruikersnaam of het wachtwoord niet.',
  sender: 'De mailserver weigerde het adres van de afzender.',
  recipient: 'De mailserver weigerde het adres van de ontvanger.',
  message: 'De mailserver weigerde het bericht.',
  program: 'Het programma om e-mail te versturen gaf een fout.',
  interrupted: 'De verbinding viel weg voordat de mailserver antwoordde.',
};

/** Longer than sending can take: a message that is still "sending" after this was interrupted, so its result is unknown. */
export const SENDING_TIMEOUT_MS = 10 * 60_000;

export function shownStatus(status: EmailStatus, startedAt: Date, now: Date): EmailStatus {
  return status === 'sending' && now.getTime() - startedAt.getTime() > SENDING_TIMEOUT_MS ? 'unknown' : status;
}
