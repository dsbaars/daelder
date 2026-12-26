import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { LinkList } from '../../rapporten/shared';

export const metadata: Metadata = { title: 'Instellingen voor de boekhouding' };

export default async function BoekhoudingPage() {
  await requireSessionCtx();
  const items = [{ href: '/instellingen/grootboekschema', title: 'Grootboekschema', text: 'Alle grootboekrekeningen van de administratie.' }];
  if (await sessionCan('ledger_file.upload')) items.push({ href: '/instellingen/import', title: 'Boekhouding importeren', text: 'De boekhouding van een vorig pakket overnemen uit een auditfile (XAF).' });
  return (
    <div className="max-w-4xl">
      <PageHeader title="Boekhouding" />
      <LinkList items={items} />
    </div>
  );
}
