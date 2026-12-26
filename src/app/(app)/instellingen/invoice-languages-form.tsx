'use client';

import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { DATE_NOTATIONS, type DateNotation, LANGUAGES, type Language } from '@/core/languages';
import type { InvoiceLanguageSettings } from '@/services/invoice-languages';
import { saveInvoiceLanguages } from './actions';
import { SettingsSection } from './section';

export type DateExamples = Record<Language, Record<DateNotation, string>>;

const NOTATION_NAMES: Record<DateNotation, string> = { long: 'Voluit', numeric: 'In cijfers', iso: 'ISO' };
const TITLE = 'Taal van facturen';

export function InvoiceLanguagesForm({ languages, examples }: { languages: InvoiceLanguageSettings[]; examples: DateExamples }) {
  const [rows, setRows] = useState(languages);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const change = (language: Language, patch: Partial<InvoiceLanguageSettings>) => setRows((p) => p.map((r) => (r.language === language ? { ...r, ...patch } : r)));

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    start(async () => {
      const r = await saveInvoiceLanguages(rows);
      if (r.ok) setSaved('Instellingen per taal opgeslagen.');
      else setError(r.error);
    });
  }

  return (
    <SettingsSection title={TITLE} description="De taal kies je bij het contact of op de conceptfactuur. Facturen die al definitief zijn, veranderen niet.">
      <form onSubmit={submit} className="flex flex-col gap-6" data-testid="invoice-languages-form">
        {rows.map(({ language, dateNotation, footer }) => (
          <div key={language} className="grid gap-4 @lg:grid-cols-2">
            <Field label={`Datumnotatie (${LANGUAGES[language].name})`} htmlFor={`dateNotation-${language}`}>
              <NativeSelect id={`dateNotation-${language}`} value={dateNotation} onChange={(e) => change(language, { dateNotation: e.target.value as DateNotation })}>
                {DATE_NOTATIONS.map((n) => <option key={n} value={n}>{NOTATION_NAMES[n]}: {examples[language][n]}</option>)}
              </NativeSelect>
            </Field>
            <Field label={`Voettekst (${LANGUAGES[language].name})`} htmlFor={`footer-${language}`} hint="Leeg: de factuurvoettekst uit de bedrijfsgegevens." className="@lg:col-span-2">
              <Textarea id={`footer-${language}`} lang={language} maxLength={1000} value={footer ?? ''} onChange={(e) => change(language, { footer: e.target.value })} />
            </Field>
          </div>
        ))}
        <div className="flex flex-col gap-3">
          <FormError error={error} />
          <FormSuccess message={saved} />
          <div><Button type="submit" variant="outline" disabled={pending}>Instellingen per taal opslaan</Button></div>
        </div>
      </form>
    </SettingsSection>
  );
}

/** For everybody but an owner. */
export function ReadOnlyInvoiceLanguages({ languages, examples }: { languages: InvoiceLanguageSettings[]; examples: DateExamples }) {
  return (
    <SettingsSection title={TITLE} description="Alleen een eigenaar kan de datumnotatie en voettekst per taal wijzigen.">
      <dl className="border-t border-rule" data-testid="invoice-language-facts">
        {languages.map(({ language, dateNotation, footer }) => (
          <div key={language} className="grid gap-x-4 border-b py-2 @lg:grid-cols-[12rem_1fr]">
            <dt className="text-sm text-muted-foreground">{LANGUAGES[language].name}</dt>
            <dd className="min-w-0 whitespace-pre-line wrap-anywhere">Datum als {examples[language][dateNotation]}{footer ? `\n${footer}` : ''}</dd>
          </div>
        ))}
      </dl>
    </SettingsSection>
  );
}
