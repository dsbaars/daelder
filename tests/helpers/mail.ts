import { vi } from 'vitest';
import { type SmtpServer, type SmtpServerOptions, startSmtpServer } from './smtp-server';

/** Points the app at a mail server on this computer that only keeps what it gets. */
export async function useMailServer(options: SmtpServerOptions = {}): Promise<SmtpServer> {
  const server = await startSmtpServer(options);
  vi.stubEnv('MAIL_TRANSPORT', 'smtp');
  vi.stubEnv('MAIL_FROM', 'post@example.com');
  vi.stubEnv('SMTP_HOST', '127.0.0.1');
  vi.stubEnv('SMTP_PORT', String(server.port));
  vi.stubEnv('SMTP_SECURITY', 'none');
  vi.stubEnv('SMTP_USER', '');
  vi.stubEnv('SMTP_PASSWORD', '');
  vi.stubEnv('SMTP_TLS_CA_FILE', '');
  return server;
}

/** The text and headers of a received message, decoded. */
export function readMail(raw: string): { headers: string; text: string; attachments: { filename: string; bytes: Buffer }[] } {
  const [head = ''] = raw.split('\r\n\r\n', 1);
  const headers = head.replace(/\r\n[ \t]+/g, ' ');
  const decode = (part: string): Buffer => {
    const split = part.indexOf('\r\n\r\n');
    const h = part.slice(0, split);
    const body = part.slice(split + 4);
    if (/transfer-encoding: base64/i.test(h)) return Buffer.from(body, 'base64');
    if (/transfer-encoding: quoted-printable/i.test(h)) return Buffer.from(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x: string) => String.fromCharCode(parseInt(x, 16))), 'latin1');
    return Buffer.from(body, 'latin1');
  };
  const boundary = /boundary="([^"]+)"/.exec(headers)?.[1];
  const parts = boundary ? raw.split(`--${boundary}`).slice(1, -1).map((p) => p.replace(/^\r\n/, '').replace(/\r\n$/, '')) : [raw];
  const text = parts.find((p) => /content-type: text\/plain/i.test(p));
  const attachments = parts.filter((p) => /content-disposition: attachment/i.test(p)).map((p) => ({ filename: /filename="?([^"\r\n;]+)/.exec(p)?.[1] ?? '', bytes: decode(p) }));
  const subject = headers.replace(/=\?UTF-8\?(Q|B)\?([^?]*)\?=\s*/gi, (_, kind: string, v: string) =>
    kind.toUpperCase() === 'B' ? Buffer.from(v, 'base64').toString() : Buffer.from(v.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/g, (__, x: string) => String.fromCharCode(parseInt(x, 16))), 'latin1').toString(),
  );
  return { headers: subject, text: text ? decode(text).toString('utf8').replace(/\r\n/g, '\n') : '', attachments };
}
