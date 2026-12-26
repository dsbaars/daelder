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
