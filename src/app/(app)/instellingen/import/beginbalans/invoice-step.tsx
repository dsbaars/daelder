'use client';

import { type Dispatch, type SetStateAction, useRef, useState } from 'react';
import { Field, FormError } from '@/components/form-bits';
import { CloseIcon, PlusIcon } from '@/components/icons';
import { Money } from '@/components/money';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import type { ErrorDetail } from '@/lib/action';
import type { OpeningBalanceSetup, OpeningInvoiceSide } from '@/services/opening-balance';
import { uploadInvoices } from './actions';
import { ProblemList } from './problem-list';
import { type FlowState, type InvoiceRow, type ManualRow, type Problem, addUploaded, centsOf, sideTotals, startOf } from './state';

/** Per request: what the server reads at once (services/opening-balance.ts), with room for the form around it. */
const BATCH_BYTES = 15 * 1024 * 1024;
const BATCH_FILES = 100;
const MAX_BYTES = 20 * 1024 * 1024;

function batches(files: readonly File[]): File[][] {
  const out: File[][] = [];
  let size = 0;
  for (const f of files) {
    const last = out.at(-1);
    if (last && last.length < BATCH_FILES && size + f.size <= BATCH_BYTES) {
      last.push(f);
      size += f.size;
    } else {
      out.push([f]);
      size = f.size;
    }
  }
  return out;
}

interface Props {
  side: OpeningInvoiceSide;
  state: FlowState;
  setState: Dispatch<SetStateAction<FlowState>>;
  setup: OpeningBalanceSetup;
  problems: Problem[];
}

export function InvoiceStep({ side, state, setState, setup, problems }: Props) {
  const sales = side === 'sales';
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<ErrorDetail[] | undefined>();
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const rows = state[side];
  const notes = state.notes[side];
  const totals = sideTotals(state, side, setup.accounts);
  const setRow = (id: string, p: Partial<InvoiceRow>) => setState((s) => ({ ...s, [side]: s[side].map((r) => (r.documentId === id ? { ...r, ...p } : r)) }));
  const of = (key: string) => problems.filter((p) => p.key === key).map((p) => p.message);

  async function upload(files: File[]) {
    if (files.length === 0) return;
    setError(null);
    setDetails(undefined);
    const large = files.filter((f) => f.size > MAX_BYTES);
    if (large.length > 0) return setError(`${large[0]!.name} is groter dan 20 MB. Verdeel de facturen over meer bestanden.`);
    // Notes of an earlier try would stay next to the file that is right now.
    const names = new Set(files.map((f) => f.name));
    setState((s) => ({ ...s, notes: { ...s.notes, [side]: s.notes[side].filter((n) => !names.has(n.filename.split(' / ')[0]!)) } }));
    let done = 0;
    setProgress({ done, total: files.length });
    try {
      for (const batch of batches(files)) {
        const data = new FormData();
        for (const f of batch) data.append('files', f);
        const r = await uploadInvoices(side, data);
        if (!r.ok) {
          setError(done > 0 ? `${r.error} De eerste ${done} bestanden zijn wel gelezen.` : r.error);
          setDetails(r.details);
          return;
        }
        setState((s) => addUploaded(s, side, r.data));
        done += batch.length;
        setProgress({ done, total: files.length });
      }
    } catch {
      setError('Uploaden is niet gelukt. Wat je al hebt ingevuld staat er nog; probeer het opnieuw.');
    } finally {
      setProgress(null);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex max-w-3xl flex-col gap-2 text-sm">
        {sales ? (
          <p>Exporteer in je vorige pakket de verkoopfacturen die op 31 december {state.startYear - 1} nog openstonden als UBL (e-factuur), en upload ze hier. Je hoeft geen betaalde facturen te uploaden. Doe je dat wel, zet het vinkje ervoor dan uit: in een UBL-bestand staat niet of de factuur is betaald.</p>
        ) : (
          <p>Upload de inkoopfacturen die op 31 december {state.startYear - 1} nog niet waren betaald als UBL, of vul ze zelf in.</p>
        )}
        <p>Is een deel al betaald of verrekend met een creditfactuur, verlaag dan het openstaande bedrag.</p>
        {sales && setup.withVat && (
          <p data-testid="cash-scheme">
            <strong>Gebruik je het kasstelsel?</strong> Dan is de btw op deze facturen nog niet aangegeven. Daelder neemt die btw niet op in je aangifte en ondersteunt het kasstelsel niet. Je moet die btw dan zelf aangeven in het tijdvak waarin de klant betaalt.
          </p>
        )}
        {!setup.companyKnown && <p className="text-destructive">Bij Instellingen staat nog geen KVK-nummer of btw-id. Vul dat eerst in, dan controleert Daelder of de facturen {sales ? 'van' : 'aan'} jouw bedrijf zijn.</p>}
      </div>

      <div className="flex flex-col gap-2">
        <Field label={`UBL-bestanden (.xml) of een zip met ${sales ? 'verkoopfacturen' : 'inkoopfacturen'}`} htmlFor="ubl-files" hint="Hoogstens 10 MB per factuur en 20 MB per zip.">
          <Input id="ubl-files" ref={fileInput} type="file" multiple accept=".xml,.ubl,.zip,application/xml,text/xml,application/zip" disabled={progress !== null} onChange={(e) => void upload([...(e.target.files ?? [])])} className="max-w-md" />
        </Field>
        {progress && <p className="text-sm text-muted-foreground" role="status">Bestanden worden gelezen: {progress.done} van {progress.total}...</p>}
        <FormError error={error} details={details} />
      </div>

      <Notes notes={notes} onClear={() => setState((s) => ({ ...s, notes: { ...s.notes, [side]: s.notes[side].filter((n) => n.status === 'credit') } }))} />
      <ProblemList problems={problems.filter((p) => p.key === null)} />

      {sales && <BulkCodes state={state} setState={setState} setup={setup} />}
      {rows.length > 0 && (
        <ul className="border-t border-rule" data-testid="opening-invoices" aria-label={sales ? 'Verkoopfacturen' : 'Inkoopfacturen'}>
          {rows.map((r) => (
            <Invoice key={r.documentId} row={r} side={side} setup={setup} start={startOf(state)} messages={of(r.documentId)} set={(p) => setRow(r.documentId, p)} onRemove={() => setState((s) => ({ ...s, [side]: s[side].filter((x) => x.documentId !== r.documentId) }))} />
          ))}
        </ul>
      )}
      {!sales && <Manual state={state} setState={setState} withVat={setup.withVat} messagesOf={of} />}

      <dl className="ml-auto w-full max-w-sm text-sm" data-testid={`${side}-totals`} aria-live="polite">
        <div className="flex justify-between gap-4 border-b py-2"><dt>{sales ? 'Debiteuren' : 'Crediteuren'} in de beginbalans</dt><dd><Money cents={totals.balanceCents} /></dd></div>
        <div className="flex justify-between gap-4 border-b py-2"><dt>{totals.count} {totals.count === 1 ? 'openstaande factuur' : 'openstaande facturen'}</dt><dd><Money cents={totals.documentsCents} /></dd></div>
        <div className="flex justify-between gap-4 border-b-3 border-double border-rule py-2 font-semibold">
          <dt>Zonder factuur</dt>
          <dd data-testid={`${side}-rest`} className={totals.balanceCents === totals.documentsCents ? 'text-success' : 'text-destructive'}>{formatEuro(totals.balanceCents - totals.documentsCents)}</dd>
        </div>
      </dl>
    </div>
  );
}

function Notes({ notes, onClear }: { notes: FlowState['notes']['sales']; onClear: () => void }) {
  if (notes.length === 0) return null;
  const groups = [
    { status: 'error', title: 'Niet gelezen', tone: 'text-destructive' },
    { status: 'credit', title: 'Creditfacturen: niet overgenomen', tone: '' },
    { status: 'skipped', title: 'Overgeslagen', tone: 'text-muted-foreground' },
  ] as const;
  return (
    <div className="flex flex-col gap-4 border-t border-rule pt-4 text-sm" data-testid="upload-notes">
      {groups.map((g) => {
        const list = notes.filter((n) => n.status === g.status);
        return list.length === 0 ? null : (
          <section key={g.status} data-testid={`notes-${g.status}`}>
            <h3 className={`font-semibold ${g.tone}`}>{g.title} ({list.length})</h3>
            <ul className="mt-1 divide-y">
              {list.map((n, i) => (
                <li key={`${n.filename}-${i}`} className="py-1.5"><span className="font-medium break-all">{n.filename}</span><span className="block text-muted-foreground">{n.message}</span></li>
              ))}
            </ul>
          </section>
        );
      })}
      {notes.some((n) => n.status !== 'credit') && <div><Button type="button" variant="link" className="px-0" onClick={onClear}>Meldingen wissen</Button></div>}
    </div>
  );
}

const percent = (bps: number) => `${String(bps / 100).replace('.', ',')}%`;

/** A long export has the same rate on every invoice: one choice for all that have none yet. */
function BulkCodes({ state, setState, setup }: Pick<Props, 'state' | 'setState' | 'setup'>) {
  const open = new Map<string, { rateBps: number; count: number }>();
  for (const r of state.sales.filter((x) => x.include)) {
    r.invoice.vat.forEach((v, i) => {
      if (r.vatCodeIds[i]) return;
      const key = `${v.category}|${v.rateBps}`;
      open.set(key, { rateBps: v.rateBps, count: (open.get(key)?.count ?? 0) + 1 });
    });
  }
  const groups = [...open.entries()].filter(([, g]) => g.count > 1);
  if (groups.length === 0) return null;
  const apply = (key: string, codeId: string) =>
    setState((s) => ({ ...s, sales: s.sales.map((r) => ({ ...r, vatCodeIds: r.vatCodeIds.map((c, i) => (c || `${r.invoice.vat[i]!.category}|${r.invoice.vat[i]!.rateBps}` !== key ? c : codeId)) })) }));
  return (
    <div className="flex flex-col gap-3 border-t border-rule pt-4" data-testid="bulk-codes">
      {groups.map(([key, g]) => (
        <Field key={key} label={`Btw-code voor alle ${g.count} bedragen tegen ${percent(g.rateBps)} die er nog geen hebben`} htmlFor={`bulk-${key}`} className="max-w-md">
          <NativeSelect id={`bulk-${key}`} value="" onChange={(e) => apply(key, e.target.value)}>
            <option value="">Kies een btw-code</option>
            {setup.salesVatCodes.filter((c) => c.rateBps === g.rateBps).map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
          </NativeSelect>
        </Field>
      ))}
    </div>
  );
}

function Invoice({ row, side, setup, start, messages, set, onRemove }: { row: InvoiceRow; side: OpeningInvoiceSide; setup: OpeningBalanceSetup; start: string; messages: string[]; set: (p: Partial<InvoiceRow>) => void; onRemove: () => void }) {
  const f = row.invoice;
  const name = `factuur ${f.number}`;
  const cents = centsOf(row.open);
  return (
    <li className="grid gap-x-6 gap-y-2 border-b py-3 @2xl/main:grid-cols-[1fr_8rem_10rem_auto]" data-testid="opening-invoice">
      <label className="flex min-w-0 cursor-pointer items-start gap-3">
        <Choice type="checkbox" className="mt-1 size-4 shrink-0 accent-foreground" checked={row.include} onChange={(e) => set({ include: e.target.checked })} aria-label={`${f.number} overnemen`} />
        <span className="min-w-0">
          <span className="font-medium">{f.number}</span> <span className="break-words">{f.counterparty.name}</span>
          <span className="block text-xs text-muted-foreground">{formatDateNl(f.date)}{f.dueDate ? `, vervalt ${formatDateNl(f.dueDate)}` : ''}</span>
        </span>
      </label>
      <div className="text-sm @2xl/main:text-right">
        <span className="block text-xs text-muted-foreground">Totaal</span>
        <Money cents={f.totalCents} />
      </div>
      <div>
        <label className="block text-xs text-muted-foreground @2xl/main:text-right" htmlFor={`open-${row.documentId}`}>Nog open (EUR)</label>
        <Input id={`open-${row.documentId}`} aria-label={`Openstaand bedrag ${name}`} inputMode="decimal" className="text-right tabular-nums" value={row.open} disabled={!row.include} aria-invalid={row.include && (cents === null || cents <= 0 || cents > f.payableCents) ? true : undefined} onChange={(e) => set({ open: e.target.value })} />
      </div>
      <Button type="button" variant="ghost" size="icon" className="self-end justify-self-end text-muted-foreground" aria-label={`${f.number} uit de lijst halen`} onClick={onRemove}><CloseIcon /></Button>

      {row.include && (
        <div className="flex flex-col gap-2 text-sm @2xl/main:col-span-4 @2xl/main:pl-7">
          {f.date >= start && <p className="text-destructive">Deze factuur is van na de start. Haal het vinkje weg en boek hem na de start in Daelder.</p>}
          {f.payableCents < f.totalCents && <p className="text-muted-foreground">In het bestand staat dat er al iets is betaald: nog {formatEuro(f.payableCents)}.</p>}
          {side === 'sales' && setup.withVat && f.vat.map((v, i) => (
            <div key={`${v.category}-${v.rateBps}-${i}`} className="grid items-center gap-x-3 gap-y-1 @xl/main:grid-cols-[15rem_minmax(0,20rem)]">
              <span>{formatEuro(v.baseCents)} tegen {percent(v.rateBps)}{v.category === 'E' ? ' (vrijgesteld in het bestand)' : ''}</span>
              <NativeSelect aria-label={`Btw-code ${name} ${percent(v.rateBps)}`} value={row.vatCodeIds[i] ?? ''} onChange={(e) => set({ vatCodeIds: row.vatCodeIds.map((c, n) => (n === i ? e.target.value || null : c)) })}>
                <option value="">Kies een btw-code</option>
                {setup.salesVatCodes.filter((c) => c.rateBps === v.rateBps).map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
              </NativeSelect>
            </div>
          ))}
          {side === 'sales' && !setup.withVat && setup.salesVatCodes.length > 1 && f.vat.map((v, i) => (
            <NativeSelect key={i} aria-label={`Btw-code ${name} ${percent(v.rateBps)}`} className="max-w-80" value={row.vatCodeIds[i] ?? ''} onChange={(e) => set({ vatCodeIds: row.vatCodeIds.map((c, n) => (n === i ? e.target.value || null : c)) })}>
              <option value="">Kies een btw-code</option>
              {setup.salesVatCodes.map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
            </NativeSelect>
          ))}
          {f.ownCompanyUnknown && (
            <label className="flex cursor-pointer items-start gap-3">
              <Choice type="checkbox" className="mt-0.5 size-4 shrink-0 accent-foreground" checked={row.ownCompanyConfirmed} onChange={(e) => set({ ownCompanyConfirmed: e.target.checked })} />
              <span>Er is geen KVK-nummer of btw-id om te vergelijken. {side === 'sales' ? 'De verkoper' : 'De klant'} in het bestand is {f.ownCompanyName ? `"${f.ownCompanyName}"` : 'niet ingevuld'}. Dit is mijn bedrijf.</span>
            </label>
          )}
          {messages.length > 0 && <ul className="list-disc pl-5 text-destructive" data-testid="invoice-problems">{messages.map((m) => <li key={m}>{m}</li>)}</ul>}
        </div>
      )}
    </li>
  );
}

function Manual({ state, setState, withVat, messagesOf }: { state: FlowState; setState: Props['setState']; withVat: boolean; messagesOf: (key: string) => string[] }) {
  const set = (key: number, p: Partial<ManualRow>) => setState((s) => ({ ...s, manual: s.manual.map((m) => (m.key === key ? { ...m, ...p } : m)) }));
  const add = () => setState((s) => ({ ...s, manual: [...s.manual, { key: Math.max(0, ...s.manual.map((m) => m.key)) + 1, supplierName: '', invoiceNumber: '', invoiceDate: '', dueDate: '', total: '', vat: '', open: '' }] }));
  return (
    <section className="flex flex-col gap-3 border-t border-rule pt-4" aria-labelledby="manual-heading" data-testid="manual-purchases">
      <h3 id="manual-heading" className="font-semibold">Zelf ingevulde inkoopfacturen</h3>
      {state.manual.map((m, i) => {
        const id = (field: string) => `manual-${m.key}-${field}`;
        const n = i + 1;
        const text = (field: 'supplierName' | 'invoiceNumber', label: string, max: number) => (
          <Field label={label} htmlFor={id(field)}><Input id={id(field)} aria-label={`${label} ${n}`} maxLength={max} value={m[field]} onChange={(e) => set(m.key, { [field]: e.target.value })} /></Field>
        );
        const amount = (field: 'total' | 'vat' | 'open', label: string, placeholder?: string) => (
          <Field label={label} htmlFor={id(field)}><Input id={id(field)} aria-label={`${label} ${n}`} inputMode="decimal" placeholder={placeholder} className="text-right tabular-nums" value={m[field]} aria-invalid={centsOf(m[field]) === null || undefined} onChange={(e) => set(m.key, { [field]: e.target.value })} /></Field>
        );
        const date = (field: 'invoiceDate' | 'dueDate', label: string) => (
          <Field label={label} htmlFor={id(field)}><Input id={id(field)} aria-label={`${label} ${n}`} type="date" className="dark:[color-scheme:dark]" value={m[field]} onChange={(e) => set(m.key, { [field]: e.target.value })} /></Field>
        );
        const messages = messagesOf(`manual:${m.key}`);
        return (
          <fieldset key={m.key} className="grid gap-3 border-b pb-4 @xl/main:grid-cols-2 @3xl/main:grid-cols-4" data-testid="manual-purchase">
            <legend className="sr-only">Inkoopfactuur {n}</legend>
            {text('supplierName', 'Leverancier', 200)}
            {text('invoiceNumber', 'Factuurnummer', 100)}
            {date('invoiceDate', 'Factuurdatum')}
            {date('dueDate', 'Vervaldatum')}
            {amount('total', 'Totaal incl. btw (EUR)')}
            {withVat && amount('vat', 'Waarvan btw (EUR)')}
            {amount('open', 'Nog open (EUR)', 'Alles')}
            <div className="flex items-end"><Button type="button" variant="link" className="px-0" onClick={() => setState((s) => ({ ...s, manual: s.manual.filter((x) => x.key !== m.key) }))}>Factuur {n} weghalen</Button></div>
            {messages.length > 0 && <ul className="col-span-full list-disc pl-5 text-sm text-destructive">{messages.map((x) => <li key={x}>{x}</li>)}</ul>}
          </fieldset>
        );
      })}
      <div><Button type="button" variant="link" className="px-0 font-semibold no-underline" onClick={add}><PlusIcon /> Factuur zelf invullen</Button></div>
    </section>
  );
}
