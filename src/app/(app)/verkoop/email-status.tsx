import { Badge } from '@/components/ui/badge';
import type { EmailStatus } from '@/core/invoice-email';

const STATUS: Record<EmailStatus, { label: string; variant: 'secondary' | 'outline' | 'destructive' }> = {
  sending: { label: 'Wordt verstuurd', variant: 'outline' },
  sent: { label: 'Verstuurd', variant: 'secondary' },
  failed: { label: 'Mislukt', variant: 'destructive' },
  unknown: { label: 'Onbekend', variant: 'destructive' },
};

export function EmailStatusBadge({ status }: { status: EmailStatus }) {
  return <Badge variant={STATUS[status].variant}>{STATUS[status].label}</Badge>;
}

const MOMENT = new Intl.DateTimeFormat('nl-NL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });
export const formatMoment = (iso: string) => MOMENT.format(new Date(iso)).replace(',', '');
