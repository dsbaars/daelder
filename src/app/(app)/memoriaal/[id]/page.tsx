import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { sendEmailPath } from '@/lib/email-paths';
import { requireSessionCtx } from '@/lib/session';
import { getContact } from '@/services/contacts';
import { ServiceError } from '@/services/context';
import { offerPaymentConfirmations } from '@/services/invoice-emails';
import { getManualEntry } from '@/services/manual-entries';
import { EntryForm } from '../entry-form';
import { loadFormOptions } from '../form-data';

export const metadata: Metadata = { title: 'Memoriaalboeking' };

export default async function MemoriaalDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireSessionCtx();
  const entry = await getManualEntry(ctx, id).catch((e: unknown) => {
    if (e instanceof ServiceError && (e.code === 'not_found' || e.code === 'validation')) notFound();
    throw e;
  });
  const options = await loadFormOptions();
  // A person who is archived by now and owed nothing is not in the list, but the entry still names them.
  if (options.people) {
    const known = new Set(options.people.map((p) => p.id));
    for (const contactId of new Set(entry.lines.flatMap((l) => (l.contactId && !known.has(l.contactId) ? [l.contactId] : [])))) {
      options.people.push({ id: contactId, label: (await getContact(ctx, contactId)).companyName });
    }
  }
  const paid = entry.status === 'posted' && !entry.reversalEntryId ? await offerPaymentConfirmations(ctx, entry.lines.flatMap((l) => l.salesInvoiceId ?? [])) : [];
  return (
    <div className="max-w-6xl">
      <PageHeader title={entry.status === 'posted' ? `Memoriaalboeking ${entry.entryNo ?? ''}` : 'Memoriaalboeking (concept)'} description={entry.description} />
      {paid.length > 0 && (
        <Alert className="mb-6" data-testid="confirmation-offer">
          <AlertDescription>
            {paid.map((i) => (
              <p key={i.id}>Factuur {i.number} is betaald. <Link href={sendEmailPath(i.id, 'payment_confirmation')}>Betaalbevestiging mailen</Link></p>
            ))}
          </AlertDescription>
        </Alert>
      )}
      <EntryForm entry={entry} options={options} />
    </div>
  );
}
