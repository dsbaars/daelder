import type { Administration } from '@/services/administration';
import type { Partner } from '@/services/partners';
import { SettingsSection } from './section';

type Fact = [string, string | null];

function Facts({ facts, testId }: { facts: Fact[]; testId: string }) {
  return (
    <dl className="border-t border-rule" data-testid={testId}>
      {facts.map(([label, value]) => (
        <div key={label} className="grid gap-x-4 border-b py-2 @lg:grid-cols-[12rem_1fr]">
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className="min-w-0 whitespace-pre-line wrap-anywhere">{value || '-'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The settings only an owner changes, for everybody else to read. */
export function ReadOnlySettings({ administration: a }: { administration: Administration }) {
  const facts: Fact[] = [
    ['Naam', a.name],
    ['Juridische naam', a.legalName],
    ['Adres', [a.addressLine1, a.addressLine2, [a.postalCode, a.city].filter(Boolean).join(' ')].filter(Boolean).join(', ')],
    ['Land', a.countryCode],
    ['KVK-nummer', a.kvkNumber],
    ['Btw-id', a.vatId],
    ['IBAN', a.iban],
    ['E-mailadres', a.email],
    ['Telefoon', a.phone],
    ['Btw-aangifte', a.vatPeriod === 'quarter' ? 'Per kwartaal' : 'Geen btw-aangifte'],
  ];
  return (
    <SettingsSection title="Bedrijfsgegevens" description="Alleen een eigenaar kan deze gegevens wijzigen.">
      <Facts facts={facts} testId="company-facts" />
    </SettingsSection>
  );
}

export function ReadOnlyInvoiceSettings({ administration: a, hasLogo, nextNumber }: { administration: Administration; hasLogo: boolean; nextNumber: string }) {
  const facts: Fact[] = [
    ['Logo', hasLogo ? 'Ingesteld' : 'Niet ingesteld'],
    ['Volgend factuurnummer', nextNumber],
    ['Betaaltermijn', `${a.defaultPaymentTermDays} dagen`],
    ['Factuurvoettekst', a.invoiceFooter],
  ];
  return (
    <SettingsSection title="Op je facturen" description="Alleen een eigenaar kan het logo, de factuurnummering, de betaaltermijn en de voettekst wijzigen.">
      <Facts facts={facts} testId="invoice-facts" />
    </SettingsSection>
  );
}

export function ReadOnlyPartners({ partners }: { partners: Partner[] }) {
  return (
    <SettingsSection title="Vennoten" description="Alleen een eigenaar kan de vennoten en hun aandeel in het resultaat wijzigen.">
      <dl className="border-t border-rule" data-testid="partner-facts">
        {partners.map((p) => (
          <div key={p.id} className="grid grid-cols-[1fr_auto] gap-x-4 border-b py-2">
            <dt className="min-w-0 wrap-anywhere">{p.name}</dt>
            <dd className="tabular-nums">{p.profitSharePercentage}%</dd>
          </div>
        ))}
      </dl>
    </SettingsSection>
  );
}
