import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { FormError } from '@/components/form-bits';
import { RoleNotice } from '@/components/role-notice';
import { Button } from '@/components/ui/button';
import { EMAIL_KIND_NAMES } from '@/core/invoice-email';
import { emailKindFromSlug, isNextReminder } from '@/lib/email-paths';
import { type SearchParams, param } from '@/lib/query-params';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { ServiceError } from '@/services/context';
import { type InvoiceEmailPreview, previewInvoiceEmail } from '@/services/invoice-emails';
import { TitleRow } from '../../title-row';
import { EmailForm } from './email-form';

export const metadata: Metadata = { title: 'E-mail controleren' };

export default async function InvoiceEmailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const slug = param(await searchParams, 'soort');
  const kind = isNextReminder(slug) ? 'reminder' : emailKindFromSlug(slug);
  if (!kind) notFound();
  const ctx = await requireSessionCtx();
  const back = { href: `/verkoop/${id}`, label: 'Terug naar de factuur' };
  if (!(await sessionCan('invoice_email.send'))) {
    return (
      <div className="flex max-w-3xl flex-col gap-6">
        <TitleRow title="E-mail controleren" />
        <RoleNotice back={back}>Alleen iemand met de rol Volledig of een eigenaar kan e-mail versturen.</RoleNotice>
      </div>
    );
  }
  let preview: InvoiceEmailPreview;
  try {
    preview = await previewInvoiceEmail(ctx, { invoiceId: id, kind });
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e;
    if (e.code === 'not_found') notFound();
    return (
      <div className="flex max-w-3xl flex-col gap-6">
        <TitleRow title="E-mail controleren" />
        <FormError error={e.message} />
        <div><Button variant="link" className="px-0" nativeButton={false} render={<Link href={back.href} />}>{back.label}</Button></div>
      </div>
    );
  }
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <TitleRow title={`${EMAIL_KIND_NAMES[preview.kind]} mailen`} description={`${preview.number}, ${preview.customerName}. Controleer de e-mail. Hij gaat pas weg als je op Versturen drukt.`} />
      {/* Another kind has another text, so its form starts again. */}
      <EmailForm key={preview.kind} preview={preview} />
    </div>
  );
}
