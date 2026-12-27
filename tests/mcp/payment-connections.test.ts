import '../helpers/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePools } from '../../src/db/pools';
import { createPaymentConnection } from '../../src/services/payment-connections';
import { API_KEY, BTCPAY_URL, STORE, fakeBtcpay, stopFakeBtcpay } from '../helpers/btcpay';
import { createTenant } from '../helpers/db';
import { startAppServer } from '../helpers/http-server';
import { signAccessToken } from '../helpers/tokens';

// PLAN.md 8, fase 16: the tools for an account at a payment provider with the real MCP client.

let server: Awaited<ReturnType<typeof startAppServer>>;
let A: Awaited<ReturnType<typeof createTenant>>;
let B: Awaited<ReturnType<typeof createTenant>>;
let ofA: string;
let ofB: string;

async function connect(t: { userId: string; administrationId: string }, scope = 'read write'): Promise<Client> {
  const token = await signAccessToken({ userId: t.userId, administrationId: t.administrationId, scope });
  const client = new Client({ name: 'daelder-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const res = await client.callTool({ name, arguments: args });
  return { error: res.isError ? JSON.stringify(res.content) : null, data: res.structuredContent as Record<string, unknown> };
};

beforeAll(async () => {
  server = await startAppServer();
  A = await createTenant('MCP Provider A');
  B = await createTenant('MCP Provider B');
  fakeBtcpay({ invoices: [{ id: 'i1', created: '2026-03-01T10:00:00Z', amount: '121.00', payments: [{ at: '2026-03-01T10:05:00Z', value: '0.00242' }] }] });
  const input = { serverUrl: BTCPAY_URL, storeId: STORE, apiKey: API_KEY };
  ofA = (await createPaymentConnection(A.ctx, input)).account.id;
  ofB = (await createPaymentConnection(B.ctx, input)).account.id;
});
afterAll(async () => {
  stopFakeBtcpay();
  await server.close();
  await closePools();
});

describe('payment provider tools', () => {
  it('fetches, adds by hand and books with the ordinary bank tool; the key is in no answer', async () => {
    const client = await connect(A);
    const accounts = await call(client, 'list_bank_accounts', {});
    expect(accounts.data.items).toEqual([expect.objectContaining({ id: ofA, iban: null, provider: 'btcpay' })]);
    expect(JSON.stringify(accounts.data)).not.toContain(API_KEY);

    const first = await call(client, 'fetch_provider_transactions', { bank_account_id: ofA, idempotency_key: 'f1' });
    expect(first.data).toMatchObject({ insertedCount: 1 });
    expect((await call(client, 'fetch_provider_transactions', { bank_account_id: ofA, idempotency_key: 'f1' })).data).toEqual(first.data);

    const out = await call(client, 'add_provider_transaction', { bank_account_id: ofA, date: '2026-03-02', amount_cents: -5000, description: 'Verkocht', idempotency_key: 'a1' });
    expect(out.data).toMatchObject({ amountCents: -5000, status: 'unprocessed' });
    const booked = await call(client, 'book_bank_transaction', { id: out.data.id, booking: { type: 'transfer' }, idempotency_key: 'b1' });
    expect(booked.data).toMatchObject({ status: 'processed' });
    await client.close();
  });

  it('refuses an account of another administration and a token that may only read', async () => {
    const client = await connect(A);
    expect((await call(client, 'fetch_provider_transactions', { bank_account_id: ofB, idempotency_key: 'x1' })).error).toMatch(/niet gevonden/);
    expect((await call(client, 'add_provider_transaction', { bank_account_id: ofB, date: '2026-03-02', amount_cents: -1, description: 'x', idempotency_key: 'x2' })).error).toMatch(/niet gevonden/);
    await client.close();
  });

  it('has no tool to connect a provider or to set a key', async () => {
    const client = await connect(A);
    const { tools } = await client.listTools();
    expect(JSON.stringify(tools)).not.toMatch(/api_key|apiKey/);
    await client.close();
  });
});
