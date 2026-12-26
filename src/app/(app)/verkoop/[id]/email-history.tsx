import type { InvoiceEmailWithText } from '@/services/invoice-email-history';
import { EmailStatusBadge, formatMoment } from '../email-status';

/** What was emailed about this invoice, newest first, with the text to open. */
export function EmailHistory({ emails }: { emails: InvoiceEmailWithText[] }) {
  if (emails.length === 0) return null;
  return (
    <section className="mt-4 flex flex-col gap-2" id="e-mails">
      <h2 className="text-lg font-semibold">E-mails</h2>
      <p className="text-sm text-muted-foreground">Verstuurd betekent dat je mailserver de e-mail heeft aangenomen. Kan die niet worden bezorgd, dan krijgt de afzender daar bericht van.</p>
      <ul className="border-t border-rule" data-testid="email-history">
        {emails.map((e) => (
          <li key={e.id} className="flex flex-col gap-1 border-b py-3" data-testid="email-history-item">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">{e.kindName}</span>
              <EmailStatusBadge status={e.status} />
              <span className="text-sm text-muted-foreground">{formatMoment(e.createdAt)}{e.sentByName ? ` door ${e.sentByName}` : ''}</span>
            </div>
            <p className="text-sm wrap-anywhere">Aan {e.recipient}</p>
            {e.failure && <p className="text-sm text-destructive">{e.failure}{e.status === 'unknown' && ' Het is niet bekend of de e-mail is verstuurd; de app probeert het niet vanzelf opnieuw.'}</p>}
            <details className="text-sm">
              <summary className="w-fit cursor-pointer underline-offset-4 hover:underline">Bekijk de tekst</summary>
              <div className="mt-2 flex flex-col gap-2 border-l-4 border-rule bg-muted px-4 py-3 wrap-anywhere">
                <p className="font-medium">{e.subject}</p>
                <p className="whitespace-pre-line">{e.body}</p>
                <p className="text-muted-foreground">{e.hasAttachment ? 'Met de pdf als bijlage.' : 'Zonder bijlage.'}</p>
              </div>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
