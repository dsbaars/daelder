import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { formatInvoiceDate } from '@/core/invoice-format';
import { DATE_NOTATIONS, LANGUAGE_CODES } from '@/core/languages';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { getAdministration } from '@/services/administration';
import { listInvoiceLanguages } from '@/services/invoice-languages';
import { listPartners } from '@/services/partners';
import { getInvoiceNumbering } from '@/services/sales-invoices';
import { getLogoDocumentId } from '@/services/settings';
import { isVatPeriodFixed } from '@/services/vat-period';
import { BackupStatus } from './backup-status';
import { CompanyForm } from './company-form';
import { type DateExamples, InvoiceLanguagesForm, ReadOnlyInvoiceLanguages } from './invoice-languages-form';
import { LogoForm } from './logo-form';
import { NumberingForm } from './numbering-form';
import { PartnersForm } from './partners-form';
import { ReadOnlyPartners, ReadOnlySettings } from './read-only-settings';

export const metadata: Metadata = { title: 'Instellingen' };

export default async function InstellingenPage() {
  const ctx = await requireSessionCtx();
  const [administration, numbering, logoId, vatPeriodFixed] = await Promise.all([getAdministration(ctx), getInvoiceNumbering(ctx), getLogoDocumentId(ctx), isVatPeriodFixed(ctx)]);
  const invoiceLanguages = await listInvoiceLanguages(ctx);
  // Made here, because a browser can have other names of months than the server that prints the invoice.
  const dateExamples = Object.fromEntries(LANGUAGE_CODES.map((l) => [l, Object.fromEntries(DATE_NOTATIONS.map((n) => [n, formatInvoiceDate('2026-04-03', l, n)]))])) as DateExamples;
  const [owner, mayImport, mayChangePartners, partners] = await Promise.all([sessionCan('administration.update'), sessionCan('ledger_file.upload'), sessionCan('partner.update'), listPartners(ctx)]);
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader
        title="Instellingen"
        description="Bedrijfsgegevens, logo, factuurnummers en de taal van facturen."
        actions={
          <>
            {owner && (
              <Button variant="outline" nativeButton={false} render={<Link href="/instellingen/personen" />}>
                Mensen met toegang
              </Button>
            )}
            <Button variant="outline" nativeButton={false} render={<Link href="/instellingen/activiteit" />}>
              Wie deed wat
            </Button>
            <Button variant="outline" nativeButton={false} render={<Link href="/instellingen/grootboekschema" />}>
              Grootboekschema
            </Button>
            {mayImport && (
              <Button variant="outline" nativeButton={false} render={<Link href="/instellingen/import" />}>
                Boekhouding importeren
              </Button>
            )}
          </>
        }
      />
      {owner ? (
        <>
          <CompanyForm administration={administration} vatPeriodFixed={vatPeriodFixed} />
          <LogoForm hasLogo={logoId !== null} />
          <NumberingForm numbering={numbering} />
          <InvoiceLanguagesForm languages={invoiceLanguages} examples={dateExamples} />
        </>
      ) : (
        <>
          <ReadOnlySettings administration={administration} hasLogo={logoId !== null} nextNumber={numbering.nextNumber} />
          <ReadOnlyInvoiceLanguages languages={invoiceLanguages} examples={dateExamples} />
        </>
      )}
      {/* Only a vof or maatschap has partners. */}
      {partners.items.length > 0 && (mayChangePartners ? <PartnersForm partners={partners.items} /> : <ReadOnlyPartners partners={partners.items} />)}
      <BackupStatus />
    </div>
  );
}
