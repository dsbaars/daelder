import { type ProviderGet, type ProviderLimits, setProviderGetForTests } from '../../src/lib/payment-providers/http';

/** Answers of BTCPay Server 2.5 with invented contents, in the shape the real API gave on testnet. */

export const BTCPAY_URL = 'https://btcpay.example.test';
export const STORE = 'StoreAbc123';
export const API_KEY = 'a'.repeat(40);
const RATE = '50000';

export interface FakePayment {
  id?: string;
  /** ISO moment. */
  at: string;
  value: string;
  status?: string;
}
export interface FakeInvoice {
  id: string;
  created: string;
  amount: string;
  status?: string;
  additionalStatus?: string;
  currency?: string;
  metadata?: Record<string, unknown>;
  payments?: FakePayment[];
  monitoringUntil?: string;
  archived?: boolean;
}

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function invoiceJson(i: FakeInvoice) {
  const payments = (i.payments ?? []).map((p, n) => ({ id: p.id ?? `${i.id}-p${n}`, receivedDate: unix(p.at), value: p.value, fee: '0.0', status: p.status ?? 'Settled', destination: 'lntb1invented' }));
  return {
    id: i.id, storeId: STORE, amount: i.amount, paidAmount: '0', currency: i.currency ?? 'EUR', type: 'Standard', checkoutLink: `${BTCPAY_URL}/i/${i.id}`,
    status: i.status ?? 'Settled', additionalStatus: i.additionalStatus ?? 'None', createdTime: unix(i.created), expirationTime: unix(i.created) + 900,
    monitoringExpiration: i.monitoringUntil ? unix(i.monitoringUntil) : unix(i.created) + 87_300, archived: i.archived ?? false, metadata: i.metadata ?? {},
    paymentMethods: [
      { paymentMethodId: 'BTC-LN', currency: 'BTC', rate: RATE, payments },
      { paymentMethodId: 'BTC-LNURL', currency: 'BTC', rate: RATE, payments: [] },
    ],
  };
}

/** Puts a BTCPay Server in place of the network. Change `invoices` between two calls to let time pass. */
export function fakeBtcpay(start: { invoices?: FakeInvoice[]; requests?: { id: string; title: string; referenceId: string | null; archived?: boolean }[]; permissions?: string[] } = {}) {
  const server = {
    invoices: start.invoices ?? [],
    requests: start.requests ?? [],
    permissions: start.permissions ?? ['btcpay.store.canviewinvoices', 'btcpay.store.canviewpaymentrequests'],
    key: API_KEY,
    calls: [] as string[],
    limits: [] as ProviderLimits[],
    /** The most requests that were busy at the same time. */
    most: 0,
    /** Something that happens while a request is under way. */
    during: null as null | (() => Promise<void>),
    respond: null as null | (() => { status: number; body: string }),
  };
  let busy = 0;
  const get: ProviderGet = async (address, headers, limits) => {
    server.most = Math.max(server.most, ++busy);
    server.limits.push(limits ?? {});
    await new Promise((done) => setTimeout(done, 1));
    await server.during?.();
    busy--;
    const url = new URL(address);
    server.calls.push(`${url.pathname}${url.search}`);
    const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });
    if (server.respond) return server.respond();
    if (headers.authorization !== `token ${server.key}`) return json({ code: 'unauthenticated' }, 401);
    if (url.pathname === '/api/v1/api-keys/current') return json({ apiKey: server.key, permissions: server.permissions });
    if (!url.pathname.startsWith(`/api/v1/stores/${STORE}/`)) return json({ code: 'missing-permission' }, 403);
    const q = url.searchParams;
    const archived = q.get('includeArchived') === 'true';
    if (url.pathname.endsWith('/payment-requests')) return json(server.requests.filter((r) => archived || !r.archived).map((r) => ({ ...r, amount: 121, currency: 'EUR' })));
    const skip = Number(q.get('skip') ?? 0);
    const all = server.invoices
      .filter((i) => unix(i.created) >= Number(q.get('startDate') ?? 0) && (archived || !i.archived))
      .sort((a, b) => unix(b.created) - unix(a.created));
    return json(all.slice(skip, skip + Number(q.get('take') ?? 50)).map(invoiceJson));
  };
  setProviderGetForTests(get);
  return server;
}
export const stopFakeBtcpay = () => setProviderGetForTests(null);
