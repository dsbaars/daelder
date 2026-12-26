import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { getCACertificates } from 'node:tls';
import { isEmailAddress } from '@/core/invoice-email';

/**
 * The mail settings of the installation (B170-B172), from `.env` only. Read apart from src/env.ts: a mistake here
 * must not stop the app. A problem names the variable, never its value.
 */

export interface SmtpConfig {
  transport: 'smtp';
  from: string;
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'none';
  login: { user: string; pass: string } | null;
  /** The certificate authorities to trust, with the one of SMTP_TLS_CA_FILE; undefined is the default of Node. */
  ca?: string[];
}

export interface SendmailConfig {
  transport: 'sendmail';
  from: string;
  path: string;
}

export type MailConfig = SmtpConfig | SendmailConfig;
export type MailSetup = { state: 'off' } | { state: 'invalid'; problems: string[] } | { state: 'ok'; config: MailConfig };

export type MailEnvironment = Partial<Record<'MAIL_TRANSPORT' | 'MAIL_FROM' | 'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_SECURITY' | 'SMTP_USER' | 'SMTP_PASSWORD' | 'SMTP_TLS_CA_FILE' | 'SENDMAIL_PATH', string>>;

const DEFAULT_PORTS = { tls: 465, starttls: 587, none: 25 } as const;
const HOST = /^(?=.{1,253}$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*$/;

/** Reads the certificates in a PEM file; null when it has none or cannot be read. */
async function readAuthorities(file: string): Promise<string[] | null> {
  try {
    const found = (await readFile(file, 'utf8')).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (!found) return null;
    found.forEach((pem) => new X509Certificate(pem));
    return found;
  } catch {
    return null;
  }
}

/** The mail settings, or what is wrong with them. Without MAIL_TRANSPORT email is off and the rest is not looked at. */
export async function mailSetup(env: MailEnvironment = process.env as MailEnvironment): Promise<MailSetup> {
  const get = (name: keyof MailEnvironment) => env[name]?.trim() ?? '';
  const transport = get('MAIL_TRANSPORT').toLowerCase();
  if (transport === '') return { state: 'off' };
  const problems: string[] = [];
  const from = get('MAIL_FROM');
  if (!isEmailAddress(from)) problems.push(from ? 'MAIL_FROM is geen geldig e-mailadres. Vul alleen het adres in, zonder naam.' : 'MAIL_FROM is leeg. Vul het adres in waarvandaan de e-mail komt.');

  if (transport === 'sendmail') {
    const program = get('SENDMAIL_PATH') || '/usr/sbin/sendmail';
    if (!path.isAbsolute(program)) problems.push('SENDMAIL_PATH moet het volledige pad van een programma zijn, zonder opties.');
    else if (!(await access(program, constants.X_OK).then(() => true, () => false))) problems.push('Het programma in SENDMAIL_PATH bestaat niet of mag niet worden uitgevoerd.');
    return problems.length > 0 ? { state: 'invalid', problems } : { state: 'ok', config: { transport, from, path: program } };
  }
  if (transport !== 'smtp') return { state: 'invalid', problems: ['MAIL_TRANSPORT moet smtp of sendmail zijn, of leeg als je geen e-mail verstuurt.', ...problems] };

  const host = get('SMTP_HOST');
  if (!host) problems.push('SMTP_HOST is leeg. Vul de naam van je mailserver in.');
  else if (!HOST.test(host) && !isIP(host)) problems.push('SMTP_HOST is geen geldige naam van een server. Zet de poort in SMTP_PORT.');
  const security = (get('SMTP_SECURITY').toLowerCase() || 'tls') as SmtpConfig['security'];
  if (!Object.hasOwn(DEFAULT_PORTS, security)) problems.push('SMTP_SECURITY moet tls, starttls of none zijn.');
  const portText = get('SMTP_PORT');
  const port = portText === '' ? DEFAULT_PORTS[security] : /^\d{1,5}$/.test(portText) ? Number(portText) : 0;
  if (port !== undefined && (port < 1 || port > 65_535)) problems.push('SMTP_PORT is geen geldige poort.');
  const user = get('SMTP_USER');
  // A password may start or end with a space.
  const pass = env.SMTP_PASSWORD ?? '';
  if ((user === '') !== (pass === '')) problems.push('Vul SMTP_USER en SMTP_PASSWORD allebei in, of laat ze allebei leeg.');
  if (security === 'none' && (user !== '' || pass !== '')) problems.push('Met SMTP_SECURITY=none is er geen versleuteling, dus dan mogen SMTP_USER en SMTP_PASSWORD niet zijn ingevuld. Gebruik tls of starttls.');
  const caFile = get('SMTP_TLS_CA_FILE');
  let ca: string[] | undefined;
  if (caFile) {
    const own = await readAuthorities(caFile);
    if (own) ca = [...getCACertificates('default'), ...own];
    else problems.push('Het bestand in SMTP_TLS_CA_FILE is niet te lezen of bevat geen geldig certificaat (PEM).');
  }
  if (problems.length > 0) return { state: 'invalid', problems };
  return { state: 'ok', config: { transport, from, host, port, security, login: user ? { user, pass } : null, ...(ca ? { ca } : {}) } };
}
