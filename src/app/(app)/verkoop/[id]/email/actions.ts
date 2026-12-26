'use server';

import { revalidatePath } from 'next/cache';
import type { EmailKind } from '@/core/invoice-email';
import { type ActionResult, runAction } from '@/lib/action';
import { requireActionCtx } from '@/lib/session';
import { type SendInvoiceEmailResult, sendInvoiceEmail } from '@/services/invoice-emails';

export interface EmailValues {
  invoiceId: string;
  kind: EmailKind;
  recipient: string;
  subject: string;
  body: string;
  sequenceNo: number;
  openCents: number;
}

export async function sendEmail(v: EmailValues): Promise<ActionResult<SendInvoiceEmailResult>> {
  const ctx = await requireActionCtx();
  // Field by field: whatever else a browser sends does not reach the service.
  const r = await runAction(() => sendInvoiceEmail(ctx, { invoiceId: v.invoiceId, kind: v.kind, recipient: v.recipient, subject: v.subject, body: v.body, sequenceNo: v.sequenceNo, openCents: v.openCents }));
  if (r.ok) {
    revalidatePath('/verkoop/herinneringen');
    revalidatePath(`/verkoop/${v.invoiceId}`);
  }
  return r;
}
