'use client';

import { useRouter } from 'next/navigation';
import { useId, useRef, useState, useTransition } from 'react';
import { Field, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { connectProvider } from './actions';
import { ApiKeyInput, DescribedError, type Failure, type Warning, Warnings } from './provider-bits';

/** Connecting a BTCPay Server, for the owner. Collapsed until asked for: the bank file is the usual way in. */
export function ConnectProvider() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [done, setDone] = useState<Warning[] | null>(null);
  const [pending, run] = useTransition();
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  const errorId = `${id}-error`;

  function close() {
    setOpen(false);
    setFailure(null);
    toggle.current?.focus();
  }

  return (
    <div className="mt-2 flex flex-col items-start gap-2">
      <Button
        ref={toggle}
        type="button"
        variant="link"
        className="h-10 px-0"
        aria-expanded={open}
        aria-controls={open ? `${id}-form` : undefined}
        onClick={() => {
          setDone(null);
          if (open) close();
          else setOpen(true);
        }}
      >
        BTCPay Server koppelen
      </Button>
      {open && (
        <form
          id={`${id}-form`}
          className="flex w-full flex-col gap-3 border-l-4 border-input pl-3"
          data-testid="connect-provider"
          aria-label="BTCPay Server koppelen"
          aria-describedby={`${id}-help`}
          method="post"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            setFailure(null);
            run(async () => {
              const r = await connectProvider(data);
              if (r.ok) {
                setDone(r.data.warnings);
                close();
                router.refresh();
              } else setFailure(r);
            });
          }}
        >
          <p id={`${id}-help`} className="max-w-prose text-sm text-muted-foreground">
            Maak de sleutel in BTCPay Server onder Account &gt; Manage Account &gt; API Keys, met alleen de rechten &quot;View invoices&quot; (<code className="break-all">btcpay.store.canviewinvoices</code>) en &quot;View your payment requests&quot; (<code className="break-all">btcpay.store.canviewpaymentrequests</code>), beperkt tot deze store. Daelder leest alleen.
          </p>
          <div className="grid items-start gap-3 @2xl/main:grid-cols-2">
            <Field label="Naam" htmlFor={`${id}-name`}>
              <Input id={`${id}-name`} name="name" defaultValue="BTCPay Server" maxLength={100} required autoFocus />
            </Field>
            <Field label="Adres van de server" htmlFor={`${id}-server`}>
              <Input id={`${id}-server`} name="serverUrl" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="https://btcpay.voorbeeld.nl" required />
            </Field>
            <Field label="Store-ID" htmlFor={`${id}-store`}>
              <Input id={`${id}-store`} name="storeId" autoComplete="off" autoCapitalize="none" spellCheck={false} required />
            </Field>
            <Field label="API-sleutel" htmlFor={`${id}-key`}>
              <ApiKeyInput id={`${id}-key`} />
            </Field>
            <Field label="Importstartdatum" htmlFor={`${id}-start`}>
              <Input id={`${id}-start`} name="importStartDate" type="date" aria-describedby={`${id}-start-hint`} />
              <p id={`${id}-start-hint`} className="text-xs text-muted-foreground">Niet verplicht. Betalingen van vóór deze datum worden overgeslagen.</p>
            </Field>
          </div>
          <DescribedError id={errorId} failure={failure} />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Button type="submit" variant="outline" disabled={pending} focusableWhenDisabled aria-describedby={failure ? errorId : undefined}>
              {pending ? 'Bezig met koppelen...' : 'Koppelen'}
            </Button>
            <Button type="button" variant="link" className="h-10 px-0" disabled={pending} onClick={close}>Annuleren</Button>
          </div>
        </form>
      )}
      {done && (
        <>
          <FormSuccess message="BTCPay Server is gekoppeld. Haal de betalingen op met Nu ophalen." />
          <Warnings warnings={done} testId="connect-warnings" />
        </>
      )}
    </div>
  );
}
