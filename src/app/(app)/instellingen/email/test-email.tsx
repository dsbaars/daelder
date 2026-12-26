'use client';

import { useState, useTransition } from 'react';
import { FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { sendTest } from './actions';

export function TestEmail({ address }: { address: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  function send() {
    if (pending) return;
    setError(null);
    setSent(null);
    start(async () => {
      const r = await sendTest();
      if (!r.ok) return setError(r.error);
      if (r.data.status === 'sent') return setSent(`Je mailserver heeft de testmail voor ${r.data.recipient} aangenomen. Kijk of hij aankomt.`);
      setError(`${r.data.status === 'unknown' ? 'Het is niet bekend of de testmail is verstuurd.' : 'De testmail is niet verstuurd.'} ${r.data.failure ?? ''}`);
    });
  }

  return (
    <div className="flex flex-col items-start gap-3" data-testid="test-email">
      <p className="text-sm">De testmail gaat naar {address}, het adres waarmee je inlogt.</p>
      <Button type="button" variant="outline" onClick={send} disabled={pending}>{pending ? 'Bezig met versturen' : 'Testmail versturen'}</Button>
      <FormError error={error} />
      <FormSuccess message={sent} />
    </div>
  );
}
