'use server';

import { revalidatePath } from 'next/cache';
import type { EmailKind } from '@/core/invoice-email';
import { type ActionResult, runAction } from '@/lib/action';
import { requireActionCtx } from '@/lib/session';
import { type EmailTextView, restoreEmailText, sendTestEmail, updateEmailText } from '@/services/email-settings';

export async function saveEmailText(input: { kind: EmailKind; subject: string; body: string }): Promise<ActionResult<EmailTextView>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => updateEmailText(ctx, { kind: input.kind, subject: input.subject, body: input.body }));
  if (r.ok) revalidatePath('/instellingen/email', 'layout');
  return r;
}

export async function restoreDefaultEmailText(kind: EmailKind): Promise<ActionResult<EmailTextView>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => restoreEmailText(ctx, { kind }));
  if (r.ok) revalidatePath('/instellingen/email', 'layout');
  return r;
}

export async function sendTest(): Promise<ActionResult<Awaited<ReturnType<typeof sendTestEmail>>>> {
  const ctx = await requireActionCtx();
  return runAction(() => sendTestEmail(ctx));
}
