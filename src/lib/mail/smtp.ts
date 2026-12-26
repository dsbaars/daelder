import { Readable } from 'node:stream';
import SMTPConnection, { type SMTPConnectionOptions } from 'nodemailer/lib/smtp-connection';
import type { EmailFailure } from '@/core/invoice-email';
import type { SmtpConfig } from './config';
import type { SendResult } from './send';

export interface SmtpTimeouts {
  /** Connecting and the first answer. */
  connectMs: number;
  /** Silence after that. */
  silenceMs: number;
  /** Everything together. */
  totalMs: number;
}
export const SMTP_TIMEOUTS: SmtpTimeouts = { connectMs: 15_000, silenceMs: 60_000, totalMs: 120_000 };

interface SmtpError {
  code?: string;
  originalCode?: string;
  command?: string;
  responseCode?: number;
}

function failureOf(e: SmtpError, phase: 'connect' | 'login' | 'send'): EmailFailure {
  if (e.code === 'ETLS' || /CERT|SELF_SIGNED|UNABLE_TO|^ERR_(?:SSL|TLS)|EPROTO/.test(`${e.code ?? ''} ${e.originalCode ?? ''}`)) return 'tls';
  if (e.code === 'EAUTH') return 'login';
  if (phase !== 'send') return 'connection';
  if (e.command === 'RCPT TO') return 'recipient';
  if (e.command === 'MAIL FROM' && e.responseCode) return 'sender';
  return e.responseCode || e.code === 'EMESSAGE' ? 'message' : 'connection';
}

/**
 * Sends one message over one connection. Uses the connection of Nodemailer and not its transport: only here is it
 * known whether the message was already on its way when the connection broke, which decides between failed and unknown.
 * The error texts of the server are not passed on, because they can hold addresses.
 */
export function sendSmtp(config: SmtpConfig, recipient: string, message: Buffer, timeouts: SmtpTimeouts = SMTP_TIMEOUTS): Promise<SendResult> {
  return new Promise((resolve) => {
    const options: SMTPConnectionOptions = {
      host: config.host,
      port: config.port,
      secure: config.security === 'tls',
      // Without this a server that does not offer STARTTLS would get the message unencrypted.
      requireTLS: config.security === 'starttls',
      ignoreTLS: config.security === 'none',
      connectionTimeout: timeouts.connectMs,
      greetingTimeout: timeouts.connectMs,
      dnsTimeout: timeouts.connectMs,
      socketTimeout: timeouts.silenceMs,
      logger: false,
      // Also when NODE_TLS_REJECT_UNAUTHORIZED turns the check off for the rest of the app.
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(config.ca ? { ca: config.ca } : {}) },
    };
    const connection = new SMTPConnection(options);
    let phase: 'connect' | 'login' | 'send' = 'connect';
    let messageStarted = false;
    let done = false;
    const finish = (result: SendResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (result.status === 'sent') connection.quit();
      else connection.close();
      resolve(result);
    };
    const fail = (e: SmtpError) => {
      const code = [e.code, e.responseCode].filter(Boolean).join(' ') || 'EUNKNOWN';
      // An answer of the server is certain. Without one the message may have been accepted.
      if (messageStarted && !e.responseCode) finish({ status: 'unknown', failure: 'interrupted', code });
      else finish({ status: 'failed', failure: failureOf(e, phase), code });
    };
    const timer = setTimeout(() => fail({ code: 'ETIMEDOUT' }), timeouts.totalMs);

    const send = () => {
      phase = 'send';
      // Read only after the server asked for the message.
      const content = Readable.from(
        (function* () {
          messageStarted = true;
          yield message;
        })(),
        { objectMode: false },
      );
      connection.send({ from: config.from, to: [recipient], size: message.length }, content, (e) => (e ? fail(e as SmtpError) : finish({ status: 'sent' })));
    };
    connection.on('error', (e: SmtpError) => fail(e));
    connection.connect((e) => {
      if (e) return fail(e as SmtpError);
      if (!config.login) return send();
      phase = 'login';
      connection.login({ user: config.login.user, pass: config.login.pass }, (err) => (err ? fail(err as SmtpError) : send()));
    });
  });
}
