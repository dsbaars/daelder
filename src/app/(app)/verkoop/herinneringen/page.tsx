import type { Metadata } from 'next';
import Link from 'next/link';
import { Money } from '@/components/money';
import { RoleNotice } from '@/components/role-notice';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EMAIL_KIND_NAMES } from '@/core/invoice-email';
import { formatDateNl } from '@/core/sales-invoice';
import { sendEmailPath } from '@/lib/email-paths';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { getEmailStatus } from '@/services/email-settings';
import { listOverdueInvoices } from '@/services/invoice-emails';
import { EmailStatusBadge, formatMoment } from '../email-status';
import { TitleRow } from '../title-row';

export const metadata: Metadata = { title: 'Herinneringen' };

const days = (n: number) => `${n} ${n === 1 ? 'dag' : 'dagen'}`;

export default async function HerinneringenPage() {
  const ctx = await requireSessionCtx();
  const [overdue, status, mayMail] = await Promise.all([listOverdueInvoices(ctx), getEmailStatus(), sessionCan('invoice_email.send')]);
  const canSend = mayMail && status.state === 'ok';
  return (
    <div className="flex max-w-5xl flex-col gap-6">
      <TitleRow title="Herinneringen" description="Facturen waarvan de betaaltermijn voorbij is. Je verstuurt elke herinnering zelf, na controle van de tekst." />
      <Alert data-testid="last-transaction">
        <AlertDescription>
          <p>
            {overdue.lastTransactionDate
              ? `De laatste geïmporteerde banktransactie is van ${formatDateNl(overdue.lastTransactionDate)}. Een betaling van daarna staat hier nog als open.`
              : 'Er zijn nog geen banktransacties geïmporteerd. Betalingen op je bankrekening staan hier dus nog als open.'}
          </p>
          {overdue.unprocessedCount > 0 && (
            <p>
              {overdue.unprocessedCount === 1 ? 'Er is 1 banktransactie nog niet verwerkt' : `Er zijn ${overdue.unprocessedCount} banktransacties nog niet verwerkt`}. Daar kan een betaling tussen zitten.{' '}
              <Link href="/bank/verwerken">Transacties verwerken</Link>
            </p>
          )}
        </AlertDescription>
      </Alert>
      {status.state !== 'ok' && <p className="text-sm text-muted-foreground">Mailen kan nu niet. Kijk bij <Link className="text-foreground underline underline-offset-4" href="/instellingen/email">Instellingen, E-mail</Link>.</p>}
      {status.state === 'ok' && !mayMail && <RoleNotice>Alleen iemand met de rol Volledig of een eigenaar kan herinneringen versturen.</RoleNotice>}
      <Table data-testid="overdue-list">
        <TableHeader>
          <TableRow className="max-md:flex max-md:justify-between">
            <TableHead className="max-md:px-0">Factuur</TableHead>
            <TableHead className="max-md:hidden">Vervaldatum</TableHead>
            <TableHead className="text-right max-md:border-l-0! max-md:px-0">Openstaand (EUR)</TableHead>
            <TableHead className="max-md:hidden">Laatste herinnering</TableHead>
            {canSend && <TableHead className="max-md:hidden"><span className="sr-only">Versturen</span></TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {overdue.items.length === 0 && <TableRow><TableCell colSpan={5} className="text-muted-foreground">Er zijn geen facturen over de vervaldatum.</TableCell></TableRow>}
          {overdue.items.map((i) => (
            <TableRow key={i.id} data-testid="overdue-row" className="max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-y-1 max-md:py-3">
              <TableCell className="whitespace-normal max-md:col-start-1 max-md:row-start-1 max-md:p-0">
                <Link className="font-medium underline-offset-4 hover:underline" href={`/verkoop/${i.id}`}>{i.number}</Link>
                <span className="block text-sm text-muted-foreground">{i.customerName}</span>
              </TableCell>
              <TableCell className="whitespace-normal max-md:col-span-2 max-md:p-0">
                <span className="md:hidden">Vervallen op </span>{formatDateNl(i.dueDate)}
                <span className="text-sm text-muted-foreground md:block"> {days(i.daysOverdue)} te laat</span>
              </TableCell>
              <TableCell className="text-right max-md:col-start-2 max-md:row-start-1 max-md:border-l-0! max-md:p-0"><Money cents={i.openCents} bare /></TableCell>
              <TableCell className="whitespace-normal max-md:col-span-2 max-md:p-0">
                {i.lastReminder ? (
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span>{EMAIL_KIND_NAMES[i.lastReminder.kind]}, {formatMoment(i.lastReminder.createdAt)}</span>
                    {i.lastReminder.status !== 'sent' && <EmailStatusBadge status={i.lastReminder.status} />}
                  </span>
                ) : (
                  <span className="text-muted-foreground">Nog geen<span className="md:hidden"> herinnering</span></span>
                )}
              </TableCell>
              {canSend && (
                <TableCell className="whitespace-normal max-md:col-span-2 max-md:p-0">
                  <Button variant="outline" size="sm" nativeButton={false} render={<Link href={sendEmailPath(i.id, 'reminder')} />}>{EMAIL_KIND_NAMES[i.nextReminder]}<span className="sr-only"> voor factuur {i.number}</span></Button>
                  {!i.hasAddress && <span className="mt-1 block text-sm text-muted-foreground">Klant heeft geen e-mailadres</span>}
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {overdue.items.length > 0 && <p className="text-sm text-muted-foreground">Samen <Money cents={overdue.totalCents} /> over de vervaldatum.</p>}
    </div>
  );
}
