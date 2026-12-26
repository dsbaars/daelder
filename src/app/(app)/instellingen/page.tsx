import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { getAdministration } from '@/services/administration';
import { listPartners } from '@/services/partners';
import { isVatPeriodFixed } from '@/services/vat-period';
import { CompanyForm } from './company-form';
import { PartnersForm } from './partners-form';
import { ReadOnlyPartners, ReadOnlySettings } from './read-only-settings';

export const metadata: Metadata = { title: 'Instellingen' };

export default async function InstellingenPage() {
  const ctx = await requireSessionCtx();
  const [administration, vatPeriodFixed] = await Promise.all([getAdministration(ctx), isVatPeriodFixed(ctx)]);
  const [owner, mayChangePartners, partners] = await Promise.all([sessionCan('administration.update'), sessionCan('partner.update'), listPartners(ctx)]);
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader title="Bedrijf" description="Bedrijfsgegevens, btw-aangifte en de start van de boekhouding." />
      {owner ? <CompanyForm administration={administration} vatPeriodFixed={vatPeriodFixed} /> : <ReadOnlySettings administration={administration} />}
      {/* Only a vof or maatschap has partners. */}
      {partners.items.length > 0 && (mayChangePartners ? <PartnersForm partners={partners.items} /> : <ReadOnlyPartners partners={partners.items} />)}
    </div>
  );
}
