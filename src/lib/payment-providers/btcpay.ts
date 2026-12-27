import { z } from 'zod';
import { type BtcpayInvoice, BtcpayDataError } from '@/core/btcpay';
import { ProviderRequestError, providerGet } from './http';

/** The part of the Greenfield API of BTCPay Server that Daelder reads. It never writes anything there. */

export interface BtcpayConnection {
  serverUrl: string;
  storeId: string;
  apiKey: string;
}

/** One line of at most 200 characters, without what the database does not take: control characters and half an emoji. */
function line(v: unknown): string | null {
  return typeof v === 'string' ? v.slice(0, 1000).replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 200).replace(/\p{Cs}/gu, '') || null : null;
}

const TOO_MUCH = 'Er staat te veel in BTCPay Server om in een keer op te halen. Kies een latere startdatum voor deze rekening.';

/** What the key needs. Anything else is more than Daelder uses. */
export const BTCPAY_PERMISSIONS = ['btcpay.store.canviewinvoices', 'btcpay.store.canviewpaymentrequests'] as const;

const PAGE = 100;
const MAX_PAGES = 200;

/**
 * What one look at the key or one fetch may cost, in total. A server that means harm, or that was broken into, must not
 * be able to fill the memory of the app or keep a user waiting. An ordinary invoice is about 5 kB.
 */
const CHECK = { bytes: 5 * 1024 * 1024, ms: 45_000 };
const FETCH = { bytes: 100 * 1024 * 1024, ms: 3 * 60_000 };
const REQUEST = { bytes: 10 * 1024 * 1024, ms: 20_000 };
const MAX_PAYMENTS = { perInvoice: 500, perFetch: 20_000 };

interface Budget {
  bytes: number;
  until: number;
}
const budget = (of: typeof FETCH): Budget => ({ bytes: of.bytes, until: Date.now() + of.ms });

/** Seconds since 1970, up to the year 9999. */
const seconds = z.number().int().nonnegative().max(253_402_300_799);
const id = z.string().regex(/^[\x21-\x7e]{1,200}$/);
const name = z.string().regex(/^[\x20-\x7e]{1,50}$/);
const amount = z.string().max(50);
const invoiceSchema = z.object({
  id,
  status: name,
  additionalStatus: name,
  amount,
  currency: name,
  createdTime: seconds,
  monitoringExpiration: seconds,
  // Only what is used is kept: a shop can put anything in here.
  metadata: z.object({ orderId: z.unknown(), itemDesc: z.unknown(), buyerName: z.unknown(), paymentRequestId: z.unknown() }).partial().nullish()
    .transform((m) => ({ orderId: line(m?.orderId), itemDesc: line(m?.itemDesc), buyerName: line(m?.buyerName), paymentRequestId: line(m?.paymentRequestId) })),
  paymentMethods: z.array(
    z.object({
      paymentMethodId: name,
      currency: name.nullish(),
      rate: amount,
      payments: z.array(z.object({ id, receivedDate: seconds, value: amount, status: name })).max(MAX_PAYMENTS.perInvoice),
    }),
  ).max(100),
});
const requestSchema = z.object({ id, title: z.unknown().transform(line), referenceId: z.unknown().transform(line) });

async function get<T>(c: BtcpayConnection, left: Budget, path: string, schema: z.ZodType<T>): Promise<T> {
  const ms = left.until - Date.now();
  if (ms <= 0) throw new ProviderRequestError('BTCPay Server antwoordt te langzaam. Er is niets opgehaald. Probeer het later opnieuw.');
  if (left.bytes <= 0) throw new ProviderRequestError(TOO_MUCH);
  const { status, body } = await providerGet(`${c.serverUrl}/api/v1/${path}`, { authorization: `token ${c.apiKey}` }, { maxBytes: Math.min(REQUEST.bytes, left.bytes), timeoutMs: Math.min(REQUEST.ms, ms) });
  left.bytes -= Buffer.byteLength(body);
  if (status === 401) throw new ProviderRequestError('BTCPay Server kent deze API-sleutel niet. Maak een nieuwe en vul die in.');
  if (status === 403) throw new ProviderRequestError(`De API-sleutel mag dit niet bij deze store. Controleer het store-ID en de rechten: ${BTCPAY_PERMISSIONS.join(' en ')}.`);
  if (status === 404) throw new ProviderRequestError('Op dit adres is geen BTCPay Server of store gevonden. Controleer het adres en het store-ID.');
  if (status === 429) throw new ProviderRequestError('BTCPay Server krijgt te veel verzoeken. Probeer het over een paar minuten opnieuw.');
  if (status !== 200) throw new ProviderRequestError(`BTCPay Server geeft een fout (${status}). Probeer het later opnieuw.`);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ProviderRequestError('Dit adres geeft geen antwoord van BTCPay Server. Controleer het adres.');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new BtcpayDataError(`Unexpected answer: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} ${i.code}`).join(', ')}`);
  return parsed.data;
}

const store = (c: BtcpayConnection) => `stores/${encodeURIComponent(c.storeId)}`;

/** Whether the key works for this store, and what it may do beyond reading. */
export async function checkBtcpayKey(c: BtcpayConnection): Promise<{ tooMany: string[] }> {
  const left = budget(CHECK);
  await get(c, left, `${store(c)}/invoices?take=1`, z.array(z.unknown()));
  // Not what is in it, only whether the key may see it: there is no way to ask for just one.
  await get(c, budget(FETCH), `${store(c)}/payment-requests`, z.array(z.unknown()));
  const { permissions } = await get(c, left, 'api-keys/current', z.object({ permissions: z.array(z.string().max(200)).max(1000) }));
  // A permission for certain stores is written with the store behind it.
  const names = new Set(permissions.map((p) => p.split(':')[0]!));
  return { tooMany: [...names].filter((p) => !(BTCPAY_PERMISSIONS as readonly string[]).includes(p)).sort() };
}

/**
 * The invoices created at or after `since`, also archived ones, with their payments. `fetchFrom` is where the
 * next time can start: the oldest invoice that can still change, because BTCPay filters on the day an invoice was
 * made and not on the day it was paid.
 */
export async function fetchBtcpayInvoices(c: BtcpayConnection, since: Date, now = new Date()): Promise<{ invoices: BtcpayInvoice[]; fetchFrom: Date }> {
  const start = Math.floor(since.getTime() / 1000);
  const left = budget(FETCH);
  const found = new Map<string, z.infer<typeof invoiceSchema>>();
  let payments = 0;
  // Newest first. An invoice made in the meantime moves the others up, so one can come twice but none is missed.
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) throw new ProviderRequestError(TOO_MUCH);
    const items = await get(c, left, `${store(c)}/invoices?startDate=${start}&includeArchived=true&includePaymentMethods=true&skip=${page * PAGE}&take=${PAGE}`, z.array(invoiceSchema).max(PAGE));
    const before = found.size;
    for (const i of items) {
      found.set(i.id, i);
      for (const m of i.paymentMethods) {
        payments += m.payments.length;
        // A stored transaction stays for good, so not one from the future either. A day for clocks that differ.
        if (m.payments.some((p) => p.receivedDate * 1000 > now.getTime() + 86_400_000)) throw new BtcpayDataError(`Invoice ${i.id} has a payment in the future`);
      }
    }
    if (payments > MAX_PAYMENTS.perFetch) throw new ProviderRequestError(TOO_MUCH);
    if (items.length < PAGE) break;
    if (found.size === before) throw new BtcpayDataError('The same page of invoices twice');
  }
  const all = [...found.values()].sort((a, b) => a.createdTime - b.createdTime || (a.id < b.id ? -1 : 1));

  const requestOf = (i: (typeof all)[number]) => i.metadata.paymentRequestId;
  const requests = new Map(all.some(requestOf) ? (await get(c, left, `${store(c)}/payment-requests?includeArchived=true`, z.array(requestSchema))).map((r) => [r.id, r]) : []);

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const canChange = all.filter((i) => i.status === 'New' || i.status === 'Processing' || i.monitoringExpiration > nowSeconds || i.paymentMethods.some((m) => m.payments.some((p) => p.status === 'Processing')));
  // An hour back for clocks that differ.
  const next = Math.min(nowSeconds - 3600, ...canChange.map((i) => i.createdTime));
  return {
    fetchFrom: new Date(Math.max(next, start) * 1000),
    invoices: all.map((i) => {
      const paid = requestOf(i);
      const request = paid ? requests.get(paid) : undefined;
      return {
        id: i.id,
        status: i.status,
        additionalStatus: i.additionalStatus,
        amount: i.amount,
        currency: i.currency,
        paymentMethods: i.paymentMethods.map((m) => ({ ...m, currency: m.currency ?? m.paymentMethodId })),
        // The order id of an invoice for a payment request is the id of that request, which says nothing.
        reference: paid ? (request?.referenceId ?? null) : i.metadata.orderId,
        itemDescription: paid ? (request?.title ?? null) : i.metadata.itemDesc,
        buyerName: i.metadata.buyerName,
      };
    }),
  };
}
