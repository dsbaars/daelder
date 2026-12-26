import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { EMAIL_FAILURE_TEXTS, EMAIL_KINDS, EMAIL_KIND_NAMES, EMAIL_STATUSES, type EmailFailure, type EmailKind, type EmailStatus, shownStatus } from '@/core/invoice-email';
import { invoiceEmails } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import type { Ctx } from './context';
import { userNames } from './user-names';

export const invoiceEmailSchema = z.object({
  id: z.uuid(),
  kind: z.enum(EMAIL_KINDS),
  kindName: z.string(),
  recipient: z.string(),
  subject: z.string(),
  status: z.enum(EMAIL_STATUSES).describe('sent: de mailserver heeft het bericht aangenomen (niet: bezorgd). failed: zeker niet verstuurd. unknown: niet bekend of het is verstuurd.'),
  failure: z.string().nullable().describe('Waarom het mislukte of onbekend is.'),
  hasAttachment: z.boolean(),
  openCents: z.number().int().describe('Wat er op dat moment openstond.'),
  sentByName: z.string().nullable(),
  createdAt: z.string(),
});
export type InvoiceEmail = z.infer<typeof invoiceEmailSchema>;
/** With the text, for the screen. MCP clients get everything but the text. */
export type InvoiceEmailWithText = InvoiceEmail & { sequenceNo: number; body: string };

const INTERRUPTED = 'De app is gestopt voordat het resultaat bekend was.';

export async function loadInvoiceEmails(tx: Tx, ctx: Ctx, invoiceId: string, now = new Date()): Promise<InvoiceEmailWithText[]> {
  const rows = await tx
    .select()
    .from(invoiceEmails)
    .where(and(eq(invoiceEmails.administrationId, ctx.administrationId), eq(invoiceEmails.salesInvoiceId, invoiceId)))
    .orderBy(desc(invoiceEmails.sequenceNo));
  const names = await userNames(tx, rows.map((r) => r.createdByUserId));
  return rows.map((r) => {
    const status = shownStatus(r.status as EmailStatus, r.createdAt, now);
    return {
      id: r.id,
      sequenceNo: r.sequenceNo,
      kind: r.kind as EmailKind,
      kindName: EMAIL_KIND_NAMES[r.kind as EmailKind],
      recipient: r.recipient,
      subject: r.subject,
      body: r.body,
      status,
      failure: r.failure ? EMAIL_FAILURE_TEXTS[r.failure as EmailFailure] : status === 'unknown' ? INTERRUPTED : null,
      hasAttachment: r.documentId !== null,
      openCents: r.openCents,
      sentByName: names.get(r.createdByUserId) ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  });
}
