import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEFAULT_EMAIL_TEXTS,
  EMAIL_FAILURE_TEXTS,
  EMAIL_KINDS,
  EMAIL_KIND_NAMES,
  EMAIL_LANGUAGES,
  type EmailKind,
  type EmailStatus,
  type EmailText,
  emailTemplateErrors,
  isEmailAddress,
  normalizeEmailText,
} from '@/core/invoice-email';
import { users } from '@/db/schema/auth';
import { administrations, emailTexts } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type MailConfig, mailSetup } from '@/lib/mail/config';
import { sendMail } from '@/lib/mail/send';
import { type LimitName, consume } from '@/lib/rate-limit';
import { type Ctx, ServiceError, notFound } from './context';
import { mutate, parseInput, read, requirePermission } from './run';

/** The mail settings of the installation, the texts of each administration, and the test email (B170-B178). */

const LANGUAGE = EMAIL_LANGUAGES[0];

// ===== Is email set up =====

export type EmailStatusView = { state: 'off' } | { state: 'invalid'; problems: string[] } | { state: 'ok'; from: string; transport: MailConfig['transport'] };

/** Whether this installation can send email. Never the name of the server, the user or the password. */
export async function getEmailStatus(): Promise<EmailStatusView> {
  const setup = await mailSetup();
  return setup.state === 'ok' ? { state: 'ok', from: setup.config.from, transport: setup.config.transport } : setup;
}

export async function requireMailConfig(): Promise<MailConfig> {
  const setup = await mailSetup();
  if (setup.state === 'ok') return setup.config;
  throw new ServiceError('validation', setup.state === 'off' ? 'E-mail is niet ingesteld voor deze installatie.' : 'De instellingen voor e-mail kloppen niet. Kijk bij Instellingen, E-mail wat er mis is.');
}

/** An email to a customer cannot be undone, and its texts are settings: neither is possible through MCP (B174). */
export function refuseMcp(ctx: Ctx): void {
  if (ctx.source === 'mcp') throw new ServiceError('forbidden', 'E-mail versturen kan alleen in de app zelf.');
}

export function limitEmails(name: Extract<LimitName, `email${string}`>, key: string): void {
  const wait = consume(name, key);
  if (wait) throw new ServiceError('rate_limited', `Er zijn te veel e-mails achter elkaar verstuurd. Probeer het over ${Math.ceil(wait / 60)} minuten opnieuw.`);
}

/** Who the email comes from: the name of the company, and where answers go. */
export async function loadSender(tx: Tx, ctx: Ctx): Promise<{ name: string; replyTo: string | null; iban: string | null }> {
  const [adm] = await tx.select({ name: administrations.name, legalName: administrations.legalName, email: administrations.email, iban: administrations.iban }).from(administrations).where(eq(administrations.id, ctx.administrationId));
  if (!adm) throw notFound('Administratie');
  return { name: adm.legalName ?? adm.name, replyTo: adm.email && isEmailAddress(adm.email) ? adm.email : null, iban: adm.iban };
}

// ===== Texts =====

export interface EmailTextView extends EmailText {
  kind: EmailKind;
  kindName: string;
  isDefault: boolean;
}

export async function loadEmailText(tx: Tx, ctx: Ctx, kind: EmailKind): Promise<EmailText & { isDefault: boolean }> {
  const [own] = await tx
    .select({ subject: emailTexts.subject, body: emailTexts.body })
    .from(emailTexts)
    .where(and(eq(emailTexts.administrationId, ctx.administrationId), eq(emailTexts.kind, kind), eq(emailTexts.language, LANGUAGE)));
  return own ? { ...own, isDefault: false } : { ...DEFAULT_EMAIL_TEXTS[LANGUAGE][kind], isDefault: true };
}

export function listEmailTexts(ctx: Ctx): Promise<EmailTextView[]> {
  return read(ctx, async (tx) => {
    const out: EmailTextView[] = [];
    for (const kind of EMAIL_KINDS) out.push({ kind, kindName: EMAIL_KIND_NAMES[kind], ...(await loadEmailText(tx, ctx, kind)) });
    return out;
  });
}

const kindInput = z.enum(EMAIL_KINDS);

export async function updateEmailText(ctx: Ctx, input: { kind: EmailKind; subject: string; body: string }): Promise<EmailTextView> {
  refuseMcp(ctx);
  const data = parseInput(z.object({ kind: kindInput, subject: z.string(), body: z.string() }).strict(), input);
  const text = normalizeEmailText(data);
  return mutate(ctx, { action: 'email_text.update', entityType: 'email_text', input: data }, async (tx) => {
    const errors = emailTemplateErrors(data.kind, text);
    if (errors.length > 0) throw new ServiceError('validation', errors.join(' '));
    const [row] = await tx
      .insert(emailTexts)
      .values({ administrationId: ctx.administrationId, kind: data.kind, language: LANGUAGE, ...text })
      .onConflictDoUpdate({ target: [emailTexts.administrationId, emailTexts.kind, emailTexts.language], set: { ...text, updatedAt: new Date() } })
      .returning({ id: emailTexts.id });
    return { result: { kind: data.kind, kindName: EMAIL_KIND_NAMES[data.kind], ...text, isDefault: false }, entityId: row!.id, summary: { name: EMAIL_KIND_NAMES[data.kind] } };
  });
}

/** Back to the text of Daelder: the own text is removed, so a better default in a later version is used too. */
export async function restoreEmailText(ctx: Ctx, input: { kind: EmailKind }): Promise<EmailTextView> {
  refuseMcp(ctx);
  const { kind } = parseInput(z.object({ kind: kindInput }).strict(), input);
  return mutate(ctx, { action: 'email_text.restore', entityType: 'email_text', input: { kind } }, async (tx) => {
    const [row] = await tx
      .delete(emailTexts)
      .where(and(eq(emailTexts.administrationId, ctx.administrationId), eq(emailTexts.kind, kind), eq(emailTexts.language, LANGUAGE)))
      .returning({ id: emailTexts.id });
    return { result: { kind, kindName: EMAIL_KIND_NAMES[kind], ...DEFAULT_EMAIL_TEXTS[LANGUAGE][kind], isDefault: true }, entityId: row?.id ?? null, summary: { name: EMAIL_KIND_NAMES[kind] } };
  });
}

// ===== Test email =====

const TEST_BODY = 'Dit is een testmail van Daelder. Als je dit leest, werkt het versturen van e-mail.\n\nAls je deze e-mail beantwoordt, gaat het antwoord naar het e-mailadres in de bedrijfsgegevens.\n';

/** Sends a test email to the address of whoever asks, never to another one. */
export async function sendTestEmail(ctx: Ctx): Promise<{ recipient: string; status: Exclude<EmailStatus, 'sending'>; failure: string | null }> {
  refuseMcp(ctx);
  await requirePermission(ctx, 'email.send_test');
  const config = await requireMailConfig();
  const { recipient, sender } = await mutate(ctx, { action: 'email.send_test', entityType: 'email', input: {} }, async (tx) => {
    const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, ctx.userId));
    if (!user || !isEmailAddress(user.email)) throw new ServiceError('validation', 'Je eigen e-mailadres is niet geschikt om naar te mailen.');
    limitEmails('emailTest', ctx.userId);
    return { result: { recipient: user.email, sender: await loadSender(tx, ctx) } };
  });
  const result = await sendMail(config, { id: randomUUID(), to: recipient, fromName: sender.name, replyTo: sender.replyTo, subject: 'Testmail van Daelder', body: TEST_BODY, attachment: null });
  return { recipient, status: result.status, failure: result.status === 'sent' ? null : EMAIL_FAILURE_TEXTS[result.failure] };
}
