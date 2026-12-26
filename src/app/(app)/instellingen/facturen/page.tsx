import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { getAdministration } from '@/services/administration';
import { getInvoiceNumbering } from '@/services/sales-invoices';
import { getLogoDocumentId } from '@/services/settings';
import { InvoiceDefaultsForm } from '../invoice-defaults-form';
import { LogoForm } from '../logo-form';
import { NumberingForm } from '../numbering-form';
import { ReadOnlyInvoiceSettings } from '../read-only-settings';

export const metadata: Metadata = { title: 'Instellingen voor facturen' };

export default async function FactuurinstellingenPage() {
  const ctx = await requireSessionCtx();
  const [administration, numbering, logoId, owner] = await Promise.all([getAdministration(ctx), getInvoiceNumbering(ctx), getLogoDocumentId(ctx), sessionCan('administration.update')]);
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader title="Facturen" description="Logo, factuurnummers, betaaltermijn en voettekst." />
      {owner ? (
        <>
          <LogoForm hasLogo={logoId !== null} />
          <NumberingForm numbering={numbering} />
          <InvoiceDefaultsForm administration={administration} />
        </>
      ) : (
        <ReadOnlyInvoiceSettings administration={administration} hasLogo={logoId !== null} nextNumber={numbering.nextNumber} />
      )}
    </div>
  );
}
