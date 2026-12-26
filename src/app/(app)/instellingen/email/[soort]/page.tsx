import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/form-bits';
import { EMAIL_KIND_NAMES } from '@/core/invoice-email';
import { emailKindFromSlug } from '@/lib/email-paths';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { getEmailStatus, listEmailTexts } from '@/services/email-settings';
import { TextForm } from './text-form';

export const metadata: Metadata = { title: 'Tekst van e-mail' };

export default async function EmailTextPage({ params }: { params: Promise<{ soort: string }> }) {
  const kind = emailKindFromSlug((await params).soort);
  if (!kind) notFound();
  const ctx = await requireSessionCtx();
  // Without a mail server there is nothing to write a text for.
  if ((await getEmailStatus()).state !== 'ok') notFound();
  const [texts, owner] = await Promise.all([listEmailTexts(ctx), sessionCan('email_text.update')]);
  const text = texts.find((t) => t.kind === kind)!;
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader title={`Tekst: ${EMAIL_KIND_NAMES[kind].toLowerCase()}`} description={text.isDefault ? 'Dit is de standaardtekst.' : 'Dit is je eigen tekst.'} />
      <TextForm key={kind} text={text} readOnly={!owner} />
      <p className="mt-6 text-sm"><Link className="underline underline-offset-4" href="/instellingen/email">Terug naar E-mail</Link></p>
    </div>
  );
}
