'use client';

import { useRef, useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { EXAMPLE_VALUES, MAX_BODY, MAX_SUBJECT, emailTemplateErrors, fillEmailText, isReminder, placeholdersFor } from '@/core/invoice-email';
import type { EmailTextView } from '@/services/email-settings';
import { restoreDefaultEmailText, saveEmailText } from '../actions';

export function TextForm({ text, readOnly }: { text: EmailTextView; readOnly: boolean }) {
  const { kind } = text;
  const [subject, setSubject] = useState(text.subject);
  const [body, setBody] = useState(text.body);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // Where a placeholder goes: the field that was used last.
  const last = useRef<'subject' | 'body'>('body');

  const problems = emailTemplateErrors(kind, { subject, body });
  const example = fillEmailText(kind, { subject, body }, EXAMPLE_VALUES);

  function insert(name: string) {
    const inSubject = last.current === 'subject';
    const field = inSubject ? subjectRef.current : bodyRef.current;
    if (!field) return;
    const token = `{${name}}`;
    const from = field.selectionStart ?? field.value.length;
    const next = field.value.slice(0, from) + token + field.value.slice(field.selectionEnd ?? from);
    if (inSubject) setSubject(next);
    else setBody(next);
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(from + token.length, from + token.length);
    });
  }

  function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    start(async () => {
      const r = await saveEmailText({ kind, subject, body });
      if (!r.ok) return setError(r.error);
      setSubject(r.data.subject);
      setBody(r.data.body);
      setSuccess('Tekst opgeslagen.');
    });
  }

  function restore() {
    setError(null);
    setSuccess(null);
    start(async () => {
      const r = await restoreDefaultEmailText(kind);
      if (!r.ok) return setError(r.error);
      setSubject(r.data.subject);
      setBody(r.data.body);
      setSuccess('De standaardtekst staat terug.');
    });
  }

  return (
    <div className="flex flex-col gap-8">
      <form onSubmit={save} className="flex flex-col gap-5" data-testid="email-text-form">
        <Field label="Onderwerp" htmlFor="text-subject">
          <Input id="text-subject" ref={subjectRef} required maxLength={MAX_SUBJECT} disabled={readOnly} value={subject} onFocus={() => (last.current = 'subject')} onChange={(e) => setSubject(e.target.value)} />
        </Field>
        <Field label="Tekst" htmlFor="text-body" hint={isReminder(kind) ? 'De standaardtekst vraagt alleen om het openstaande bedrag. Voor incassokosten bij een consument gelden wettelijke regels, met een vaste termijn en een vaste inhoud van de brief. Zoek die eerst uit als je kosten wilt noemen.' : undefined}>
          <Textarea id="text-body" ref={bodyRef} required maxLength={MAX_BODY} rows={12} className="min-h-64" disabled={readOnly} value={body} onFocus={() => (last.current = 'body')} onChange={(e) => setBody(e.target.value)} />
        </Field>
        {!readOnly && (
          <>
            <FormError error={error ?? (problems.length > 0 ? problems.join(' ') : null)} />
            <FormSuccess message={success} />
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <Button type="submit" disabled={pending || problems.length > 0}>Opslaan</Button>
              <Button type="button" variant="link" className="px-0" disabled={pending || text.isDefault} onClick={restore}>Standaardtekst terugzetten</Button>
            </div>
          </>
        )}
      </form>
      <section className="flex flex-col gap-2">
        <h2 className="text-lg">Invulvelden</h2>
        <p className="text-sm text-muted-foreground">{readOnly ? 'Deze velden vult de app in bij het versturen.' : 'Kies een veld om het in de tekst te zetten. De app vult het in als je een e-mail opent.'}</p>
        <ul className="border-t border-rule" data-testid="placeholders">
          {placeholdersFor(kind).map((p) => (
            <li key={p.name} className="grid items-center gap-x-4 border-b py-1.5 text-sm @lg/main:grid-cols-[12rem_1fr]">
              <span>{readOnly ? `{${p.name}}` : <Button type="button" variant="link" className="h-auto px-0" onClick={() => insert(p.name)}>{`{${p.name}}`}</Button>}</span>
              <span className="text-muted-foreground">{p.description}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-lg">Voorbeeld</h2>
        <p className="text-sm text-muted-foreground">Met verzonnen gegevens.</p>
        <div className="flex flex-col gap-3 border border-rule px-4 py-3 text-sm wrap-anywhere" data-testid="email-example">
          <p className="font-medium">{example.subject}</p>
          <p className="whitespace-pre-line">{example.body}</p>
        </div>
      </section>
    </div>
  );
}
