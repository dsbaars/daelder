'use client';

import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { Administration } from '@/services/administration';
import { saveInvoiceDefaults } from './actions';
import { SettingsSection } from './section';

export function InvoiceDefaultsForm({ administration: a }: { administration: Administration }) {
  const [term, setTerm] = useState(String(a.defaultPaymentTermDays));
  const [footer, setFooter] = useState(a.invoiceFooter ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    start(async () => {
      const r = await saveInvoiceDefaults({ defaultPaymentTermDays: term, invoiceFooter: footer });
      if (r.ok) setSaved('Betaaltermijn en voettekst opgeslagen.');
      else setError(r.error);
    });
  }

  return (
    <SettingsSection title="Betaaltermijn en voettekst" description="Gelden voor facturen die je daarna definitief maakt.">
      <form onSubmit={submit} className="grid gap-4 @lg:grid-cols-2">
        <Field label="Betaaltermijn (dagen)" htmlFor="defaultPaymentTermDays"><Input id="defaultPaymentTermDays" value={term} onChange={(e) => setTerm(e.target.value)} inputMode="numeric" /></Field>
        <Field label="Factuurvoettekst" htmlFor="invoiceFooter" className="@lg:col-span-2"><Textarea id="invoiceFooter" value={footer} onChange={(e) => setFooter(e.target.value)} /></Field>
        <div className="flex flex-col gap-3 @lg:col-span-2">
          <FormError error={error} />
          <FormSuccess message={saved} />
          <div><Button type="submit" variant="outline" disabled={pending}>Betaaltermijn en voettekst opslaan</Button></div>
        </div>
      </form>
    </SettingsSection>
  );
}
