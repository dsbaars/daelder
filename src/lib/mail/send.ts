import { type EmailFailure, isEmailAddress } from '@/core/invoice-email';
import type { MailConfig } from './config';
import { type MailMessage, buildMessage } from './message';
import { sendWithSendmail } from './sendmail';
import { sendSmtp } from './smtp';

/** `code` is for the log: a code of the connection or the server, without addresses or text. */
export type SendResult = { status: 'sent' } | { status: 'failed' | 'unknown'; failure: EmailFailure; code: string };

/** Sends one email and never throws: a message that may have been accepted is `unknown`, not failed. */
export async function sendMail(config: MailConfig, message: MailMessage): Promise<SendResult> {
  let result: SendResult;
  // Checked where the message is made as well as in the forms: this is the last place before the mail server.
  if (!isEmailAddress(message.to) || !isEmailAddress(config.from) || (message.replyTo !== null && !isEmailAddress(message.replyTo))) {
    result = { status: 'failed', failure: 'recipient', code: 'EADDRESS' };
  } else {
    try {
      const raw = await buildMessage(config.from, message);
      result = config.transport === 'smtp' ? await sendSmtp(config, message.to, raw) : await sendWithSendmail(config, message.to, raw);
    } catch (e) {
      // Only making the message and starting can throw; both are before anything was sent.
      result = { status: 'failed', failure: 'message', code: (e as { code?: string }).code ?? 'EMESSAGE' };
    }
  }
  if (result.status !== 'sent') console.warn(`Email ${message.id} not sent (${result.status}): ${result.failure}, ${result.code}`);
  return result;
}
