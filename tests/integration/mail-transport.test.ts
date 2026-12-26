import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MailConfig, MailEnvironment } from '@/lib/mail/config';
import { mailSetup } from '@/lib/mail/config';
import { type MailMessage, buildMessage } from '@/lib/mail/message';
import { sendMail } from '@/lib/mail/send';
import { sendWithSendmail } from '@/lib/mail/sendmail';
import { sendSmtp } from '@/lib/mail/smtp';
import { type SmtpServer, type SmtpServerOptions, makeCertificates, startSmtpServer } from '../helpers/smtp-server';

let certs: ReturnType<typeof makeCertificates>;
let dir: string;
const servers: SmtpServer[] = [];
const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

const PDF = new TextEncoder().encode('%PDF-1.7\ninvented\n');
const LOGIN = { user: 'daelder', pass: 's3cret-pass word' };
const message = (o: Partial<MailMessage> = {}): MailMessage => ({
  id: '0199aaaa-0000-7000-8000-000000000001',
  to: 'klant@example.com',
  fromName: 'Voorbeeld & Zn. "BV"',
  replyTo: 'administratie@example.test',
  subject: 'Factuur 2026-0001: café',
  body: 'Beste J. Jansen,\n\n.een regel met een punt\nVan € 1.210,00\n',
  attachment: { filename: 'factuur-2026-0001.pdf', bytes: PDF },
  ...o,
});

async function server(o: SmtpServerOptions = {}): Promise<SmtpServer> {
  const s = await startSmtpServer(o);
  servers.push(s);
  return s;
}

async function configFor(s: SmtpServer, env: MailEnvironment = {}): Promise<MailConfig> {
  const setup = await mailSetup({ MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'facturen@example.com', SMTP_HOST: 'localhost', SMTP_PORT: String(s.port), SMTP_TLS_CA_FILE: certs.caFile, ...env });
  if (setup.state !== 'ok') throw new Error(JSON.stringify(setup));
  return setup.config;
}
const withLogin = { SMTP_USER: LOGIN.user, SMTP_PASSWORD: LOGIN.pass };
const plain = { SMTP_SECURITY: 'none', SMTP_TLS_CA_FILE: '' };

beforeAll(() => {
  certs = makeCertificates('localhost');
  dir = mkdtempSync(path.join(tmpdir(), 'daelder-sendmail-'));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  warn.mockClear();
});
afterAll(() => {
  certs.remove();
  rmSync(dir, { recursive: true, force: true });
});

describe('smtp', () => {
  it('sends over TLS from the start, with a login and a private authority', async () => {
    const s = await server({ secure: true, certificate: certs.server, login: LOGIN });
    expect(await sendMail(await configFor(s, withLogin), message())).toEqual({ status: 'sent' });
    expect(s.received).toHaveLength(1);
    const [mail] = s.received;
    expect(mail).toMatchObject({ from: 'facturen@example.com', to: ['klant@example.com'], encrypted: true });
    expect(mail!.raw).toMatch(/^From: "Voorbeeld & Zn\. \\"BV\\"" <facturen@example\.com>\r$/m);
    expect(mail!.raw).toMatch(/^Reply-To: administratie@example\.test\r$/m);
    expect(mail!.raw).toMatch(/^To: klant@example\.com\r$/m);
    expect(mail!.raw).toContain('Message-ID: <0199aaaa-0000-7000-8000-000000000001@example.com>');
    expect(mail!.raw).toContain('filename=factuur-2026-0001.pdf');
    expect(mail!.raw).toContain(Buffer.from(PDF).toString('base64'));
    expect(mail!.raw).not.toMatch(/<html|<img|text\/html/i);
    expect(warn).not.toHaveBeenCalled();
  });

  it('sends over STARTTLS, and logs in only after it', async () => {
    const s = await server({ starttls: true, certificate: certs.server, login: LOGIN });
    expect(await sendMail(await configFor(s, { SMTP_SECURITY: 'starttls', ...withLogin }), message())).toEqual({ status: 'sent' });
    expect(s.received[0]!.encrypted).toBe(true);
    const verbs = s.commands.map((c) => c.split(' ')[0]);
    expect(verbs.indexOf('STARTTLS')).toBeGreaterThan(-1);
    expect(verbs.indexOf('AUTH')).toBeGreaterThan(verbs.indexOf('STARTTLS'));
  });

  it('never goes on without encryption when the server does not offer STARTTLS', async () => {
    const s = await server({ login: LOGIN });
    expect(await sendMail(await configFor(s, { SMTP_SECURITY: 'starttls', ...withLogin }), message())).toMatchObject({ status: 'failed', failure: 'tls' });
    expect(s.received).toEqual([]);
    expect(s.commands.join('\n')).not.toMatch(/AUTH|MAIL|RCPT|DATA/);
    expect(s.commands.join('\n')).not.toContain(Buffer.from(`\0${LOGIN.user}\0${LOGIN.pass}`).toString('base64'));
  });

  it.each(['tls', 'starttls'] as const)('refuses a certificate it cannot check (%s), also when the check is off for the rest of the app', async (security) => {
    const secure = security === 'tls';
    const unknownAuthority = await server({ secure, starttls: !secure, certificate: certs.server, login: LOGIN });
    const otherHost = await server({ secure, starttls: !secure, certificate: certs.otherHost, login: LOGIN });
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    try {
      expect(await sendMail(await configFor(unknownAuthority, { SMTP_SECURITY: security, SMTP_TLS_CA_FILE: '', ...withLogin }), message())).toMatchObject({ status: 'failed', failure: 'tls' });
      expect(await sendMail(await configFor(otherHost, { SMTP_SECURITY: security, ...withLogin }), message())).toMatchObject({ status: 'failed', failure: 'tls' });
    } finally {
      vi.unstubAllEnvs();
    }
    for (const s of [unknownAuthority, otherHost]) {
      expect(s.received).toEqual([]);
      expect(s.commands.join('\n')).not.toMatch(/AUTH|MAIL/);
    }
  });

  it('sends without encryption or login to a relay', async () => {
    const s = await server({ starttls: true, certificate: certs.otherHost });
    expect(await sendMail(await configFor(s, plain), message({ attachment: null, replyTo: null }))).toEqual({ status: 'sent' });
    expect(s.received[0]!.encrypted).toBe(false);
    expect(s.received[0]!.raw).not.toMatch(/Reply-To|multipart/);
  });

  it('does not send without the login when the server refuses it or has none', async () => {
    const wrong = await server({ secure: true, certificate: certs.server, login: { user: 'daelder', pass: 'other' } });
    expect(await sendMail(await configFor(wrong, withLogin), message())).toEqual({ status: 'failed', failure: 'login', code: 'EAUTH 535' });
    const none = await server({ secure: true, certificate: certs.server });
    expect(await sendMail(await configFor(none, withLogin), message())).toMatchObject({ status: 'failed', failure: 'login' });
    expect([...wrong.received, ...none.received]).toEqual([]);
  });

  it.each([
    ['MAIL', 'sender'],
    ['RCPT', 'recipient'],
    ['DATA', 'message'],
    ['message', 'message'],
  ] as const)('is failed when the server refuses at %s', async (refuse, failure) => {
    const s = await server({ refuse });
    expect(await sendMail(await configFor(s, plain), message())).toMatchObject({ status: 'failed', failure });
    expect(s.received).toEqual([]);
  });

  it('is unknown when the connection breaks after the message, and failed before it', async () => {
    const after = await server({ drop: 'message' });
    expect(await sendMail(await configFor(after, plain), message())).toMatchObject({ status: 'unknown', failure: 'interrupted' });
    expect(after.received).toHaveLength(1);
    const before = await server({ drop: 'DATA' });
    expect(await sendMail(await configFor(before, plain), message())).toMatchObject({ status: 'failed', failure: 'connection' });
    const greeting = await server({ drop: 'greeting' });
    expect(await sendMail(await configFor(greeting, plain), message())).toMatchObject({ status: 'failed', failure: 'connection' });
  });

  it('is unknown when the server is silent after the message, and failed when it is not there', async () => {
    const slow = await server({ delayMs: 5_000 });
    const config = await configFor(slow, plain);
    if (config.transport !== 'smtp') throw new Error('smtp');
    const raw = await buildMessage(config.from, message());
    expect(await sendSmtp(config, 'klant@example.com', raw, { connectMs: 1000, silenceMs: 200, totalMs: 5000 })).toMatchObject({ status: 'unknown', failure: 'interrupted' });
    expect(await sendSmtp(config, 'klant@example.com', raw, { connectMs: 1000, silenceMs: 5000, totalMs: 300 })).toMatchObject({ status: 'unknown', failure: 'interrupted' });
    const gone = await server();
    const goneConfig = await configFor(gone, plain);
    await gone.close();
    expect(await sendMail(goneConfig, message())).toMatchObject({ status: 'failed', failure: 'connection' });
  });

  it('logs no address, text or password', async () => {
    const s = await server({ refuse: 'RCPT' });
    await sendMail(await configFor(s, plain), message());
    const wrong = await server({ secure: true, certificate: certs.server, login: { user: 'x', pass: 'y' } });
    await sendMail(await configFor(wrong, withLogin), message());
    expect(warn).toHaveBeenCalledTimes(2);
    const log = JSON.stringify(warn.mock.calls);
    expect(log).toContain('EENVELOPE 550');
    expect(log).not.toMatch(/klant|example|facturen|2026-0001|s3cret|daelder/i);
  });
});

describe('what goes into a message', () => {
  it('keeps headers and recipients out of names, subject and addresses', async () => {
    const s = await server();
    const evil = 'x\r\nBcc: iemand@example.com\r\n\r\nbody';
    expect(await sendMail(await configFor(s, plain), message({ fromName: evil, subject: evil }))).toEqual({ status: 'sent' });
    const head = s.received[0]!.raw.split('\r\n\r\n')[0]!;
    expect(head).not.toMatch(/^Bcc:/im);
    expect(s.received[0]!.to).toEqual(['klant@example.com']);
    for (const to of ['a@example.com, b@example.com', 'a@example.com\r\nRCPT TO:<b@example.com>', '-oQ/tmp@example.com', 'Jan <a@example.com>']) {
      expect(await sendMail(await configFor(s, plain), message({ to }))).toMatchObject({ status: 'failed', code: 'EADDRESS' });
      expect(await sendMail(await configFor(s, plain), message({ replyTo: to }))).toMatchObject({ status: 'failed', code: 'EADDRESS' });
    }
    expect(s.received).toHaveLength(1);
  });

  it('is all ASCII with short lines, whatever the text is', async () => {
    const raw = (await buildMessage('facturen@example.com', message({ fromName: 'Café Zoë', body: `€ ${'lang '.repeat(400)}\n🧾` }))).toString('latin1');
    expect(raw).toMatch(/^[\t\r\n -~]*$/);
    expect(Math.max(...raw.split('\r\n').map((l) => l.length))).toBeLessThanOrEqual(998);
  });
});

describe('sendmail', () => {
  const program = (name: string, script: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const configOf = async (file: string) => {
    const setup = await mailSetup({ MAIL_TRANSPORT: 'sendmail', MAIL_FROM: 'facturen@example.com', SENDMAIL_PATH: file });
    if (setup.state !== 'ok' || setup.config.transport !== 'sendmail') throw new Error(JSON.stringify(setup));
    return setup.config;
  };

  it('hands the message over without a shell, and without the passwords of the app', async () => {
    const out = path.join(dir, 'out');
    vi.stubEnv('SMTP_PASSWORD', 'do-not-pass-on');
    const file = program('ok', `for a in "$@"; do echo "[$a]" >> "${out}.args"; done\ncat > "${out}.eml"\nenv > "${out}.env"`);
    expect(await sendMail(await configOf(file), message({ to: "a'b&c+d@example.com" }))).toEqual({ status: 'sent' });
    vi.unstubAllEnvs();
    expect(readFileSync(`${out}.args`, 'utf8')).toBe("[-i]\n[-f]\n[facturen@example.com]\n[--]\n[a'b&c+d@example.com]\n");
    const eml = readFileSync(`${out}.eml`, 'utf8');
    expect(eml).toContain('Subject: ');
    expect(eml).not.toContain('\r');
    expect(readFileSync(`${out}.env`, 'utf8')).not.toMatch(/PASSWORD|DATABASE|SECRET/);
  });

  it('tells a refusal from an unknown result', async () => {
    expect(await sendMail(await configOf(program('refuse', 'exit 67')), message())).toEqual({ status: 'failed', failure: 'program', code: 'exit 67' });
    expect(await sendMail(await configOf(program('queued', 'cat > /dev/null; exit 75')), message())).toMatchObject({ status: 'unknown', code: 'exit 75' });
    expect(await sendMail(await configOf(program('killed', 'kill -9 $$')), message())).toMatchObject({ status: 'unknown', code: 'SIGKILL' });
    const slow = await configOf(program('slow', 'exec sleep 20'));
    expect(await sendWithSendmail(slow, 'klant@example.com', Buffer.from('x'), 200)).toMatchObject({ status: 'unknown', code: 'ETIMEDOUT' });
    const gone = program('gone', 'exit 0');
    const config = await configOf(gone);
    rmSync(gone);
    expect(await sendMail(config, message())).toEqual({ status: 'failed', failure: 'program', code: 'ENOENT' });
  });

  it('is never started with an address that looks like an option', async () => {
    const mark = path.join(dir, 'started');
    const config = await configOf(program('mark', `touch "${mark}"`));
    expect(await sendMail(config, message({ to: '-oQ/tmp@example.com' }))).toMatchObject({ status: 'failed' });
    expect(existsSync(mark)).toBe(false);
  });
});

describe('mailSetup', () => {
  const ok = { MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'facturen@example.com', SMTP_HOST: 'smtp.example.com' };
  const problems = async (env: MailEnvironment) => {
    const setup = await mailSetup(env);
    return setup.state === 'invalid' ? setup.problems : [];
  };

  it('is off without MAIL_TRANSPORT, whatever else is filled in', async () => {
    expect(await mailSetup({})).toEqual({ state: 'off' });
    expect(await mailSetup({ MAIL_TRANSPORT: ' ', SMTP_PORT: 'x', MAIL_FROM: 'x' })).toEqual({ state: 'off' });
  });
  it('uses TLS from the start, and the usual port of each kind', async () => {
    expect(await mailSetup(ok)).toEqual({ state: 'ok', config: { transport: 'smtp', from: 'facturen@example.com', host: 'smtp.example.com', port: 465, security: 'tls', login: null } });
    expect(await mailSetup({ ...ok, SMTP_SECURITY: 'STARTTLS' })).toMatchObject({ config: { port: 587, security: 'starttls' } });
    expect(await mailSetup({ ...ok, SMTP_SECURITY: 'none' })).toMatchObject({ config: { port: 25, security: 'none' } });
    expect(await mailSetup({ ...ok, SMTP_PORT: '2525', SMTP_USER: 'u', SMTP_PASSWORD: ' p ' })).toMatchObject({ config: { port: 2525, login: { user: 'u', pass: ' p ' } } });
  });
  it('refuses a login without encryption, and half a login', async () => {
    expect(await problems({ ...ok, SMTP_SECURITY: 'none', SMTP_USER: 'u', SMTP_PASSWORD: 'p' })).toEqual([expect.stringMatching(/geen versleuteling/)]);
    expect(await problems({ ...ok, SMTP_SECURITY: 'none', SMTP_PASSWORD: 'p' })).toHaveLength(2);
    expect(await problems({ ...ok, SMTP_USER: 'u' })).toEqual([expect.stringMatching(/allebei/)]);
  });
  it('names the variable and never its value', async () => {
    const wrong = { MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'Naam <geheim@example.com>', SMTP_HOST: 'geheim:465', SMTP_PORT: 'geheim', SMTP_SECURITY: 'geheim', SMTP_USER: 'geheim', SMTP_TLS_CA_FILE: '/geheim' };
    const found = await problems(wrong);
    for (const name of ['MAIL_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURITY', 'SMTP_USER', 'SMTP_TLS_CA_FILE']) expect(found.join('\n')).toContain(name);
    expect(found.join('\n')).not.toMatch(/geheim/);
    expect(await problems({ ...ok, MAIL_TRANSPORT: 'geheim' })).toEqual([expect.stringMatching(/^MAIL_TRANSPORT/)]);
    expect(await problems({ MAIL_TRANSPORT: 'smtp' })).toHaveLength(2);
  });
  it('refuses a file without a certificate and a sendmail with options', async () => {
    const file = path.join(dir, 'no.pem');
    writeFileSync(file, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
    expect(await problems({ ...ok, SMTP_TLS_CA_FILE: file })).toHaveLength(1);
    const sendmail = { MAIL_TRANSPORT: 'sendmail', MAIL_FROM: 'a@example.com' };
    expect(await problems({ ...sendmail, SENDMAIL_PATH: '/bin/sh -c x' })).toHaveLength(1);
    expect(await problems({ ...sendmail, SENDMAIL_PATH: 'sendmail' })).toHaveLength(1);
  });
});
