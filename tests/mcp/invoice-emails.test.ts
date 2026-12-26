import '../helpers/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { closePools } from '../../src/db/pools';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { previewInvoiceEmail, sendInvoiceEmail } from '../../src/services/invoice-emails';
import { createTenant } from '../helpers/db';
import { startAppServer } from '../helpers/http-server';
import { useMailServer } from '../helpers/mail';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';
import type { SmtpServer } from '../helpers/smtp-server';
import { signAccessToken } from '../helpers/tokens';

// Issue #45, B174: an MCP client can read what was emailed, and cannot send or change the texts.

let T: Awaited<ReturnType<typeof createTenant>>;
let server: Awaited<ReturnType<typeof startAppServer>>;
let mail: SmtpServer;
let client: Client;

beforeAll(async () => {
  mail = await useMailServer();
  server = await startAppServer();
  T = await createTenant('MCP Mail');
  await completeSeller(T.ctx, 'MCP Mail');
  client = new Client({ name: 'daelder-test', version: '1.0.0' });
  const token = await signAccessToken({ userId: T.userId, administrationId: T.administrationId });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
});
afterAll(async () => {
  await client.close();
  await server.close();
  await mail.close();
  vi.unstubAllEnvs();
  await closePdfBrowser();
  await closePools();
});

it('shows the history of an invoice without the text', async () => {
  const invoice = await finalInvoice(T.ctx, (await dutchCustomer(T.ctx, { email: 'klant@example.com' })).id);
  const read = async () => {
    const r = await client.callTool({ name: 'get_sales_invoice', arguments: { id: invoice.id } });
    expect(r.isError).toBeFalsy();
    return (r.structuredContent as { emails: Record<string, unknown>[] }).emails;
  };
  expect(await read()).toEqual([]);
  const p = await previewInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice' });
  await sendInvoiceEmail(T.ctx, { invoiceId: invoice.id, kind: 'invoice', recipient: p.recipient, subject: p.subject, body: p.body, sequenceNo: 1, openCents: p.openCents });
  const emails = await read();
  expect(emails).toEqual([expect.objectContaining({ kind: 'invoice', kindName: 'Factuur', recipient: 'klant@example.com', status: 'sent', hasAttachment: true, sentByName: 'MCP Mail' })]);
  expect(emails[0]).not.toHaveProperty('body');
});

it('has no tool that sends an email or changes a text', async () => {
  const { tools } = await client.listTools();
  expect(tools.filter((t) => /mail|send|remind|text/i.test(t.name)).map((t) => t.name)).toEqual([]);
});
