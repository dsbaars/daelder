'use client';

import { FormError } from '@/components/form-bits';
import { Input } from '@/components/ui/input';
import type { ErrorDetail } from '@/lib/action';

export interface Warning {
  code: string;
  message: string;
}

export function Warnings({ warnings, testId }: { warnings: Warning[]; testId: string }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="list-disc pl-5 text-sm text-warning" data-testid={testId} role="status">
      {warnings.map((w, i) => (
        <li key={`${w.code}-${i}`}>{w.message}</li>
      ))}
    </ul>
  );
}

export interface Failure {
  error: string;
  details?: ErrorDetail[];
}

/** A form error with an id, so the form and its button can point at it with aria-describedby. */
export function DescribedError({ id, failure }: { id: string; failure: Failure | null }) {
  return (
    <div id={id}>
      <FormError error={failure?.error ?? null} details={failure?.details} />
    </div>
  );
}

/**
 * The field for an API key. It is deliberately uncontrolled: React copies the value of a controlled input into the
 * `value` attribute, which would put the key in the page's HTML.
 */
export function ApiKeyInput({ id, describedBy, autoFocus }: { id: string; describedBy?: string; autoFocus?: boolean }) {
  return <Input id={id} name="apiKey" type="password" autoComplete="off" spellCheck={false} required autoFocus={autoFocus} aria-describedby={describedBy} />;
}
