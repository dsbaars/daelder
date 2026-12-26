import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { LinkList } from '../../rapporten/shared';

export const metadata: Metadata = { title: 'Instellingen voor toegang' };

export default async function ToegangPage() {
  await requireSessionCtx();
  const items = [{ href: '/instellingen/activiteit', title: 'Wie deed wat', text: 'Alle wijzigingen in deze administratie, met naam en tijd.' }];
  if (await sessionCan('member.invite')) items.unshift({ href: '/instellingen/personen', title: 'Mensen met toegang', text: 'Wie bij deze administratie kan, en wat ze mogen.' });
  return (
    <div className="max-w-4xl">
      <PageHeader title="Toegang" />
      <LinkList items={items} />
    </div>
  );
}
