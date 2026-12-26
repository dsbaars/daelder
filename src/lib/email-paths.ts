import type { EmailKind } from '@/core/invoice-email';

/** The kinds of email in an address, such as /verkoop/<id>/email?soort=herinnering. */
const SLUGS: Record<EmailKind, string> = {
  invoice: 'factuur',
  credit_note: 'creditfactuur',
  reminder_first: 'eerste-herinnering',
  reminder_second: 'tweede-herinnering',
  reminder_final: 'laatste-herinnering',
  payment_confirmation: 'betaalbevestiging',
};
/** The next reminder, whichever that is. */
const NEXT_REMINDER = 'herinnering';

export const emailTextPath = (kind: EmailKind) => `/instellingen/email/${SLUGS[kind]}`;
export const sendEmailPath = (invoiceId: string, kind: EmailKind | 'reminder') => `/verkoop/${invoiceId}/email?soort=${kind === 'reminder' ? NEXT_REMINDER : SLUGS[kind]}`;

export function emailKindFromSlug(slug: string | undefined): EmailKind | undefined {
  return (Object.keys(SLUGS) as EmailKind[]).find((k) => SLUGS[k] === slug);
}
export const isNextReminder = (slug: string | undefined) => slug === NEXT_REMINDER;
