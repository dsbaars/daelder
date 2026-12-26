'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';
import { Field, FormError } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { EMAIL_KIND_NAMES, type EmailKind, MAX_BODY, MAX_SUBJECT } from '@/core/invoice-email';
import { sendEmailPath } from '@/lib/email-paths';
import type { InvoiceEmailPreview } from '@/services/invoice-emails';
import { sendEmail } from './actions';

/** The email as it goes out. What was sent or paid since this page was opened is checked when sending. */
export function EmailForm({ preview: p }: { preview: InvoiceEmailPreview }) {
  const router = useRouter();
  const [recipient, setRecipient] = useState(p.recipient);
  const [subject, setSubject] = useState(p.subject);
  const [body, setBody] = useState(p.body);
  // Kept here: after a failure the same text can go again, as the next email.
  const [sequenceNo, setSequenceNo] = useState(p.sequenceNo);
  const [openCents] = useState(p.openCents);
  const [warnings] = useState(p.warnings);
  const [error, setError] = useState<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  const [unknown, setUnknown] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const back = `/verkoop/${p.invoiceId}`;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    start(async () => {
      const r = await sendEmail({ invoiceId: p.invoiceId, kind: p.kind, recipient, subject, body, sequenceNo, openCents });
      if (!r.ok) {
        setOutdated(r.code === 'conflict');
        return setError(r.error);
      }
      if (r.data.status === 'sent') {
        toast.success(`E-mail verstuurd naar ${recipient.trim()}.`);
        return router.push(back);
      }
      if (r.data.status === 'unknown') return setUnknown(r.data.failure);
      setSequenceNo(r.data.nextSequenceNo);
      setError(`De e-mail is niet verstuurd. ${r.data.failure ?? ''} Je kunt het opnieuw proberen.`);
    });
  }

  if (unknown !== null) {
    return (
      <div className="flex flex-col gap-4">
        <Alert variant="destructive" data-testid="email-unknown">
          <AlertDescription>
            <p>Het is niet bekend of de e-mail is verstuurd. {unknown}</p>
            <p>De app verstuurt hem niet vanzelf nog een keer. Vraag het na bij de klant of kijk bij je mailserver voordat je opnieuw verstuurt.</p>
          </AlertDescription>
        </Alert>
        <div><Button nativeButton={false} render={<Link href={back} />}>Terug naar de factuur</Button></div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5" data-testid="email-form">
      {warnings.length > 0 && (
        <Alert data-testid="email-warnings">
          <AlertDescription>
            <ul className="flex flex-col gap-2">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
          </AlertDescription>
        </Alert>
      )}
      {p.kinds.length > 1 && (
        <Field label="Soort herinnering" htmlFor="kind" hint={`Voorstel: ${EMAIL_KIND_NAMES[p.suggestedKind].toLowerCase()}. Bij een andere soort begin je met de tekst van die soort.`}>
          <NativeSelect id="kind" value={p.kind} disabled={pending} onChange={(e) => router.replace(sendEmailPath(p.invoiceId, e.target.value as EmailKind))} className="w-64">
            {p.kinds.map((k) => <option key={k} value={k}>{EMAIL_KIND_NAMES[k]}</option>)}
          </NativeSelect>
        </Field>
      )}
      <dl className="grid gap-x-4 gap-y-1 border-y border-rule py-3 text-sm @lg/main:grid-cols-[7rem_1fr]">
        <dt className="text-muted-foreground">Van</dt>
        <dd className="wrap-anywhere">{p.fromName} &lt;{p.from}&gt;</dd>
        {p.replyTo && <><dt className="text-muted-foreground">Antwoord aan</dt><dd className="wrap-anywhere">{p.replyTo}</dd></>}
        <dt className="text-muted-foreground">Bijlage</dt>
        <dd data-testid="email-attachment">
          {p.attachment ? <a className="underline underline-offset-4" href={`/verkoop/${p.invoiceId}/pdf`} target="_blank" rel="noreferrer">{p.attachment}</a> : 'Geen'}
        </dd>
      </dl>
      <Field label="Aan" htmlFor="recipient" hint="Eén e-mailadres. Het adres van de klant wijzig je bij Contacten.">
        <Input id="recipient" type="email" required maxLength={254} autoComplete="off" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
      </Field>
      <Field label="Onderwerp" htmlFor="subject">
        <Input id="subject" required maxLength={MAX_SUBJECT} value={subject} onChange={(e) => setSubject(e.target.value)} />
      </Field>
      <Field label="Tekst" htmlFor="body" hint="De invulvelden zijn hier al ingevuld. Wat je nu ziet, krijgt de klant.">
        <Textarea id="body" required maxLength={MAX_BODY} rows={12} className="min-h-64" value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      <FormError error={error} />
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {outdated ? (
          <Button type="button" onClick={() => window.location.reload()}>E-mail opnieuw openen</Button>
        ) : (
          <Button type="submit" disabled={pending}>{pending ? 'Bezig met versturen' : 'Versturen'}</Button>
        )}
        <Button variant="link" className="px-0" nativeButton={false} render={<Link href={back} />}>Annuleren</Button>
      </div>
    </form>
  );
}
