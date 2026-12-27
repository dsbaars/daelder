'use client';

import { useRouter } from 'next/navigation';
import { useId, useRef, useState, useTransition } from 'react';
import { useCan } from '@/components/access-provider';
import { Field, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { today } from '@/core/today';
import type { BankAccount } from '@/services/bank';
import type { FetchResult } from '@/services/payment-connections';
import { addTransaction, disconnectProvider, fetchProvider, updateProviderKey } from './actions';
import { ApiKeyInput, DescribedError, type Failure, type Warning, Warnings } from './provider-bits';

const MOMENT = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });

type Panel = 'key' | 'add' | null;

/** What an account at a payment provider has on top of a bank account: fetching, adding by hand and the key. */
export function ProviderAccount({ account }: { account: BankAccount & { connection: NonNullable<BankAccount['connection']> } }) {
  const router = useRouter();
  const may = useCan();
  const { connection } = account;
  const [panel, setPanel] = useState<Panel>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [fetched, setFetched] = useState<FetchResult | null>(null);
  const [message, setMessage] = useState<{ text: string; warnings: Warning[] } | null>(null);
  const [pending, run] = useTransition();
  const addToggle = useRef<HTMLButtonElement>(null);
  const keyToggle = useRef<HTMLButtonElement>(null);
  const id = useId();

  const canFetch = connection.connected && may('payment_connection.fetch');
  const canAdd = may('bank_transaction.add');
  const canKey = may('payment_connection.update');
  const canDisconnect = connection.connected && may('payment_connection.disconnect');
  const keyLabel = connection.connected ? 'API-sleutel wijzigen' : 'Opnieuw koppelen';

  function reset() {
    setFailure(null);
    setFetched(null);
    setMessage(null);
  }

  function show(next: Panel) {
    reset();
    setPanel(panel === next ? null : next);
  }

  function close() {
    (panel === 'add' ? addToggle : keyToggle).current?.focus();
    setPanel(null);
    setFailure(null);
  }

  return (
    <div className="flex flex-col gap-3" data-testid="provider-account">
      <div className="flex flex-col gap-0.5 text-sm text-muted-foreground">
        <p className="break-all" data-testid="provider-connection">
          Server: {connection.serverUrl}, store-ID: {connection.storeId}
        </p>
        <p data-testid="provider-last-fetched">{connection.lastFetchedAt ? `Laatst opgehaald: ${MOMENT.format(new Date(connection.lastFetchedAt))}` : 'Nog niet opgehaald'}</p>
        {!connection.connected && (
          <p className="text-warning" data-testid="provider-disconnected">
            Ontkoppeld: er wordt niets opgehaald.{canKey ? ' Vul een nieuwe API-sleutel in om weer te koppelen.' : ' Een eigenaar kan weer koppelen.'}
          </p>
        )}
      </div>

      {(canFetch || canAdd || canKey || canDisconnect) && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          {canFetch && (
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              focusableWhenDisabled
              onClick={() => {
                reset();
                run(async () => {
                  const r = await fetchProvider(account.id);
                  if (r.ok) {
                    setFetched(r.data);
                    router.refresh();
                  } else setFailure(r);
                });
              }}
            >
              Nu ophalen
            </Button>
          )}
          {canAdd && (
            <Button ref={addToggle} type="button" variant="link" className="h-10 px-0" disabled={pending} aria-expanded={panel === 'add'} aria-controls={panel === 'add' ? `${id}-add` : undefined} onClick={() => show('add')}>
              Transactie toevoegen
            </Button>
          )}
          {canKey && (
            <Button ref={keyToggle} type="button" variant="link" className="h-10 px-0" disabled={pending} aria-expanded={panel === 'key'} aria-controls={panel === 'key' ? `${id}-key` : undefined} onClick={() => show('key')}>
              {keyLabel}
            </Button>
          )}
          {canDisconnect && (
            <Button
              type="button"
              variant="link"
              className="h-10 px-0"
              disabled={pending}
              onClick={() => {
                if (!window.confirm(`${account.name} ontkoppelen? De API-sleutel wordt verwijderd. De rekening, de transacties en de boekingen blijven staan.`)) return;
                reset();
                setPanel(null);
                run(async () => {
                  const r = await disconnectProvider(account.id);
                  if (r.ok) {
                    setMessage({ text: 'Ontkoppeld. De API-sleutel is verwijderd.', warnings: [] });
                    router.refresh();
                  } else setFailure(r);
                });
              }}
            >
              Ontkoppelen
            </Button>
          )}
        </div>
      )}

      {panel === 'key' && canKey && (
        <form
          id={`${id}-key`}
          className="flex flex-col gap-3 border-l-4 border-input pl-3"
          data-testid="provider-key-form"
          aria-label={keyLabel}
          method="post"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            data.set('bankAccountId', account.id);
            setFailure(null);
            run(async () => {
              const r = await updateProviderKey(data);
              if (r.ok) {
                close();
                setMessage({ text: 'De nieuwe API-sleutel is opgeslagen.', warnings: r.data.warnings });
                router.refresh();
              } else setFailure(r);
            });
          }}
        >
          <div className="grid items-start gap-3 @2xl/main:grid-cols-2">
            <Field label="Nieuwe API-sleutel" htmlFor={`${id}-new-key`}>
              <ApiKeyInput id={`${id}-new-key`} autoFocus />
            </Field>
            <Field label="Nieuw adres van de server" htmlFor={`${id}-server`}>
              <Input id={`${id}-server`} name="serverUrl" inputMode="url" autoCapitalize="none" spellCheck={false} aria-describedby={`${id}-server-hint`} />
              <p id={`${id}-server-hint`} className="text-xs text-muted-foreground">Alleen invullen als de server is verhuisd. De store-ID blijft gelijk.</p>
            </Field>
          </div>
          <DescribedError id={`${id}-key-error`} failure={failure} />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Button type="submit" variant="outline" disabled={pending} focusableWhenDisabled aria-describedby={failure ? `${id}-key-error` : undefined}>Sleutel opslaan</Button>
            <Button type="button" variant="link" className="h-10 px-0" disabled={pending} onClick={close}>Annuleren</Button>
          </div>
        </form>
      )}

      {panel === 'add' && canAdd && (
        <form
          id={`${id}-add`}
          className="flex flex-col gap-3 border-l-4 border-input pl-3"
          data-testid="add-transaction-form"
          aria-label="Transactie toevoegen"
          aria-describedby={`${id}-add-help`}
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            data.set('bankAccountId', account.id);
            setFailure(null);
            run(async () => {
              const r = await addTransaction(data);
              if (r.ok) {
                close();
                setMessage({ text: 'Transactie toegevoegd. Ze staat bij de onverwerkte transacties.', warnings: [] });
                router.refresh();
              } else setFailure(r);
            });
          }}
        >
          <p id={`${id}-add-help`} className="max-w-prose text-sm text-muted-foreground">
            Voor wat BTCPay Server niet meldt, zoals bitcoin die je hebt verkocht of uitgegeven. De transactie komt binnen als onverwerkt en boek je zoals elke andere. Ze kan niet worden gewijzigd of verwijderd; een fout herstel je met het tegengestelde bedrag.
          </p>
          <div className="grid items-start gap-3 @2xl/main:grid-cols-[12rem_auto_12rem] @2xl/main:justify-start @2xl/main:gap-x-6">
            <Field label="Datum" htmlFor={`${id}-date`}>
              <Input id={`${id}-date`} name="date" type="date" defaultValue={today()} max={today()} required autoFocus />
            </Field>
            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1.5 font-sans text-sm font-normal tracking-normal text-muted-foreground [font-stretch:normal]">Richting</legend>
              <div className="flex h-10 items-center gap-5 text-sm">
                <label className="flex items-center gap-2"><Choice type="radio" name="direction" value="out" defaultChecked /> Af</label>
                <label className="flex items-center gap-2"><Choice type="radio" name="direction" value="in" /> Bij</label>
              </div>
            </fieldset>
            <Field label="Bedrag in euro's" htmlFor={`${id}-amount`}>
              <Input id={`${id}-amount`} name="amount" inputMode="decimal" autoComplete="off" placeholder="0,00" required />
            </Field>
          </div>
          <Field label="Omschrijving" htmlFor={`${id}-description`}>
            <Input id={`${id}-description`} name="description" maxLength={500} required />
          </Field>
          <DescribedError id={`${id}-add-error`} failure={failure} />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Button type="submit" variant="outline" disabled={pending} focusableWhenDisabled aria-describedby={failure ? `${id}-add-error` : undefined}>Toevoegen</Button>
            <Button type="button" variant="link" className="h-10 px-0" disabled={pending} onClick={close}>Annuleren</Button>
          </div>
        </form>
      )}

      {panel === null && <DescribedError id={`${id}-error`} failure={failure} />}

      <div aria-live="polite" className="flex flex-col gap-2 empty:hidden">
        {pending && panel === null && <p className="text-sm text-muted-foreground">Bezig...</p>}
        {fetched && (
          <div className="flex flex-col gap-1 text-sm" data-testid="fetch-result">
            <p className="font-medium">{fetched.insertedCount === 0 ? 'Opgehaald: niets nieuws.' : 'Opgehaald.'}</p>
            <ul>
              <li><span data-testid="fetch-new">{fetched.insertedCount}</span> nieuw</li>
              <li><span data-testid="fetch-duplicate">{fetched.duplicateCount}</span> al eerder opgehaald</li>
              <li><span data-testid="fetch-skipped">{fetched.skippedCount}</span> van vóór de startdatum, overgeslagen</li>
              <li><span data-testid="fetch-pending">{fetched.pendingCount}</span> met een betaling die nog niet definitief is (komt een volgende keer)</li>
            </ul>
            <Warnings warnings={fetched.warnings} testId="fetch-warnings" />
          </div>
        )}
        {message && (
          <>
            <FormSuccess message={message.text} />
            <Warnings warnings={message.warnings} testId="provider-warnings" />
          </>
        )}
      </div>
    </div>
  );
}
