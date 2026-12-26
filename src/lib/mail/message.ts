import MailComposer from 'nodemailer/lib/mail-composer';
import { oneLine } from '@/core/invoice-email';

/** One plain text email to one recipient. Everything else in the message is decided here, not by the user. */
export interface MailMessage {
  /** Becomes the Message-ID, so a message can be found in the log of the mail server. */
  id: string;
  to: string;
  fromName: string;
  replyTo: string | null;
  subject: string;
  body: string;
  attachment: { filename: string; bytes: Uint8Array } | null;
}

/** The message as it goes over the wire (RFC 5322), with CRLF line ends. */
export async function buildMessage(from: string, m: MailMessage): Promise<Buffer> {
  return new MailComposer({
    from: { name: oneLine(m.fromName), address: from },
    to: { name: '', address: m.to },
    ...(m.replyTo ? { replyTo: { name: '', address: m.replyTo } } : {}),
    subject: oneLine(m.subject),
    text: m.body,
    messageId: `<${m.id}@${from.slice(from.lastIndexOf('@') + 1)}>`,
    attachments: m.attachment ? [{ filename: m.attachment.filename, content: Buffer.from(m.attachment.bytes), contentType: 'application/pdf' }] : [],
    disableFileAccess: true,
    disableUrlAccess: true,
  })
    .compile()
    .build();
}
