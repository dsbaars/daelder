'use client';

import { useState } from 'react';
import { EXAMPLE_VALUES, type PlaceholderValues, fillPlaceholders, placeholderExamples, unknownPlaceholders } from '@/core/invoice-text';

const inBraces = (names: string[]) => names.map((n) => `{${n}}`).join(', ');

function UnknownPlaceholders({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <p className="text-warning" data-testid="unknown-placeholders">
      {names.length === 1 ? 'Onbekende variabele' : 'Onbekende variabelen'}: {inBraces(names)}. Dit komt zo op de factuur.
    </p>
  );
}

/** Below a field of a draft: what its text becomes on the invoice (B154). Nothing for a text without placeholders. */
export function FilledText({ id, text, values, className }: { id: string; text: string; values: PlaceholderValues; className?: string }) {
  const filled = fillPlaceholders(text, values);
  if (filled.text === text && filled.unknown.length === 0 && filled.open.length === 0) return null;
  return (
    <div id={id} className={`flex min-w-0 flex-col gap-0.5 text-xs wrap-anywhere ${className ?? ''}`}>
      {filled.text !== text && (
        <p className="whitespace-pre-line text-muted-foreground" data-testid="filled-text">
          Op de factuur: <span className="text-foreground">{filled.text}</span>
        </p>
      )}
      {filled.open.includes('factuurnummer') && <p className="text-muted-foreground">Het factuurnummer komt erin bij het definitief maken.</p>}
      <UnknownPlaceholders names={filled.unknown} />
    </div>
  );
}

/** The list of placeholders with their value: of this invoice, or of an example when there is no invoice yet. Only in the page once opened. */
export function PlaceholderHelp({ values }: { values?: PlaceholderValues }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="text-xs text-muted-foreground" data-testid="placeholder-help" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="w-fit cursor-pointer">Variabelen, zoals {'{maand}'}</summary>
      {open && <PlaceholderList values={values} />}
    </details>
  );
}

function PlaceholderList({ values }: { values?: PlaceholderValues }) {
  return (
    <>
      <p className="mt-2 max-w-prose">
        Je kunt ze typen in {values ? 'de omschrijvingen, de referentie en de notities' : 'deze tekst'}. De factuurdatum bepaalt wat er komt te staan. Bij het definitief maken wordt de tekst vast.{!values && ' Voorbeeld voor een factuur van 15-01-2026:'}
      </p>
      <dl className="mt-2 grid w-fit grid-cols-[auto_1fr] gap-x-6 gap-y-0.5">
        {placeholderExamples(values ?? EXAMPLE_VALUES).map((p) => (
          <div key={p.name} className="contents">
            <dt>{`{${p.name}}`}</dt>
            <dd className="min-w-0 text-foreground wrap-anywhere">{p.value ?? (p.name === 'factuurnummer' ? 'bij het definitief maken' : '-')}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

/** Below a text without an invoice: a product description or the footer in the settings. */
export function PlaceholderHint({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-1 text-xs">
      <UnknownPlaceholders names={unknownPlaceholders(text)} />
      <PlaceholderHelp />
    </div>
  );
}
