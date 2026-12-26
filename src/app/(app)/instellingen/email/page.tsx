import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { emailTextPath } from '@/lib/email-paths';
import { getSession, requireSessionCtx, sessionCan } from '@/lib/session';
import { getEmailStatus, listEmailTexts } from '@/services/email-settings';
import { LinkList } from '../../rapporten/shared';
import { SettingsSection } from '../section';
import { TestEmail } from './test-email';

export const metadata: Metadata = { title: 'Instellingen voor e-mail' };

export default async function EmailinstellingenPage() {
  const ctx = await requireSessionCtx();
  const [status, owner, session] = await Promise.all([getEmailStatus(), sessionCan('email_text.update'), getSession()]);
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader title="E-mail" description="Facturen, herinneringen en betaalbevestigingen mailen vanuit de app." />
      <SettingsSection title="Mailserver" description="Geldt voor de hele installatie. Wie de app beheert stelt dit in op de server, niet hier.">
        {status.state === 'off' && (
          <div className="flex flex-col gap-2" data-testid="email-status">
            <p>E-mail is niet ingesteld. De app verstuurt niets.</p>
            <p className="text-sm text-muted-foreground">Wil je facturen vanuit de app mailen, vul dan de instellingen voor e-mail in het bestand .env op de server in. De uitleg staat in docs/deploy.md.</p>
          </div>
        )}
        {status.state === 'invalid' && (
          <Alert variant="destructive" data-testid="email-status">
            <AlertDescription>
              <p>De app kan geen e-mail versturen, omdat de instellingen in .env niet kloppen.</p>
              <ul className="mt-1 list-disc pl-5">{status.problems.map((p) => <li key={p}>{p}</li>)}</ul>
            </AlertDescription>
          </Alert>
        )}
        {status.state === 'ok' && (
          <dl className="border-t border-rule" data-testid="email-status">
            <div className="grid gap-x-4 border-b py-2 @lg:grid-cols-[12rem_1fr]">
              <dt className="text-sm text-muted-foreground">Versturen via</dt>
              <dd>{status.transport === 'smtp' ? 'Mailserver (SMTP)' : 'Sendmail op de server'}</dd>
            </div>
            <div className="grid gap-x-4 border-b py-2 @lg:grid-cols-[12rem_1fr]">
              <dt className="text-sm text-muted-foreground">Afzender</dt>
              <dd className="wrap-anywhere">{status.from}</dd>
            </div>
          </dl>
        )}
      </SettingsSection>
      {status.state === 'ok' && (
        <>
          {owner && session && (
            <SettingsSection title="Testmail" description="Controleer of het versturen werkt.">
              <TestEmail address={session.user.email} />
            </SettingsSection>
          )}
          <SettingsSection title="Teksten" description={owner ? 'De tekst waarmee elke e-mail begint. Voor het versturen kun je hem nog aanpassen.' : 'De tekst waarmee elke e-mail begint. Alleen een eigenaar kan deze teksten wijzigen.'}>
            <LinkList testId="email-texts" items={(await listEmailTexts(ctx)).map((t) => ({ href: emailTextPath(t.kind), title: t.kindName, text: t.isDefault ? 'Standaardtekst' : 'Eigen tekst' }))} />
          </SettingsSection>
          <SettingsSection title="Digitaal factureren">
            <p className="text-sm">Een klant moet ermee akkoord gaan dat je digitaal factureert. De app houdt dat niet bij. Vraag het na voordat je iemand de eerste factuur mailt.</p>
          </SettingsSection>
        </>
      )}
    </div>
  );
}
