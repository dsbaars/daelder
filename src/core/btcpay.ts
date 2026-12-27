import { type Cents, assertCents, divRoundHalfAwayFromZero } from './money';
import { today } from './today';

/**
 * Payments on invoices of BTCPay Server (Greenfield API) as receipts in euros, at the rate that BTCPay
 * recorded for the payment. The service fetches the invoices and stores what comes out of this.
 */

/** An answer that is not what the API describes. Nothing of it is imported. */
export class BtcpayDataError extends Error {}

/** The fields of a Greenfield invoice that count here. Amounts stay text: they never become a float. */
export interface BtcpayInvoice {
  id: string;
  status: string;
  additionalStatus: string;
  amount: string;
  currency: string;
  paymentMethods: {
    paymentMethodId: string;
    currency: string;
    /** Price of one unit of `currency` in the currency of the invoice. */
    rate: string;
    payments: {
      id: string;
      /** Seconds since 1970. */
      receivedDate: number;
      value: string;
      status: string;
    }[];
  }[];
  /** The number: the reference of the payment request, or else the order id. BTCPay does not copy the first to the invoice. */
  reference: string | null;
  /** The free text: the title of the payment request, or else the description of the invoice. */
  itemDescription: string | null;
  buyerName: string | null;
}

export interface ProviderTransaction {
  /** The fixed id at the provider; the import skips one that is already stored. */
  externalId: string;
  bookingDate: string;
  /** Positive is received, negative is paid. */
  amountCents: Cents;
  counterpartyName: string | null;
  description: string;
  raw: Record<string, string>;
}

/**
 * Why nothing came out: `open` may still change and is looked at again; `currency` is an invoice in
 * another currency than euros; `no_payment` was marked as settled by hand, without a payment.
 */
export type BtcpaySkipped = 'open' | 'currency' | 'no_payment';

const OPEN = new Set(['New', 'Processing']);
const FINAL = new Set(['Settled', 'Expired', 'Invalid']);
const PAYMENT_STATUSES = new Set(['Processing', 'Settled', 'Invalid']);

function decimal(text: string): { digits: bigint; scale: number } {
  const m = /^(\d{1,20})(?:\.(\d{1,20}))?$/.exec(text);
  if (!m) throw new BtcpayDataError(`Not a decimal amount: "${text.slice(0, 40)}"`);
  const fraction = m[2] ?? '';
  return { digits: BigInt(m[1]! + fraction), scale: fraction.length };
}

/** `value` times `rate` in cents, without floating point, rounded half up. */
export const cryptoToCents = (value: string, rate: string): Cents => roundedInTurn([{ value, rate }])[0]!;

/**
 * Each amount in cents, rounded on the running total: together they are never more than half a cent off, and an
 * amount that comes later changes none of those before it.
 */
export function roundedInTurn(amounts: readonly { value: string; rate: string }[]): Cents[] {
  let exact = 0n;
  let booked = 0;
  return amounts.map(({ value, rate }) => {
    const v = decimal(value);
    const r = decimal(rate);
    exact += v.digits * r.digits * 100n * 10n ** BigInt(40 - v.scale - r.scale);
    const total = Number(divRoundHalfAwayFromZero(exact, 10n ** 40n));
    assertCents(total);
    const cents = total - booked;
    booked = total;
    return cents;
  });
}

/** "50000.5" as "50.000,5", with every digit the provider gave. */
function dutchNumber(value: string): string {
  const [whole, fraction] = value.split('.');
  const grouped = whole!.replace(/\B(?=(\d{3})+$)/g, '.');
  return fraction ? `${grouped},${fraction}` : grouped;
}

/**
 * The receipts of one invoice, oldest first. An invoice counts once it is final and none of its payments
 * is still on its way, because a stored transaction never changes. What was really received counts, also
 * when that is a cent less than the invoice: BTCPay asks for the amount rounded up to a satoshi, so an
 * invoice that is paid in full comes out at its amount by itself.
 */
export function btcpayTransactions(invoice: BtcpayInvoice): { transactions: ProviderTransaction[]; skipped: BtcpaySkipped | null } {
  const none = (skipped: BtcpaySkipped | null) => ({ transactions: [], skipped });
  if (!OPEN.has(invoice.status) && !FINAL.has(invoice.status)) throw new BtcpayDataError(`Unknown invoice status "${invoice.status.slice(0, 40)}"`);
  const all = invoice.paymentMethods.flatMap((method) => method.payments.map((payment) => ({ method, payment })));
  for (const { payment } of all) {
    if (!PAYMENT_STATUSES.has(payment.status)) throw new BtcpayDataError(`Unknown payment status "${payment.status.slice(0, 40)}"`);
  }
  if (OPEN.has(invoice.status) || all.some(({ payment }) => payment.status === 'Processing')) return none('open');
  const settled = all.filter(({ payment }) => payment.status === 'Settled');
  if (settled.length === 0) return none(invoice.status === 'Settled' ? 'no_payment' : null);
  if (invoice.currency !== 'EUR') return none('currency');
  if (new Set(settled.map(({ payment }) => payment.id)).size !== settled.length) throw new BtcpayDataError(`Invoice ${invoice.id} has the same payment twice`);

  settled.sort((a, b) => a.payment.receivedDate - b.payment.receivedDate || (a.payment.id < b.payment.id ? -1 : 1));
  const cents = roundedInTurn(settled.map(({ method, payment }) => ({ value: payment.value, rate: method.rate })));

  // The same number twice says nothing more.
  const { reference, itemDescription } = invoice;
  const about = reference && itemDescription?.includes(reference) ? [itemDescription] : [reference, itemDescription];

  const transactions = settled.map(({ method, payment }, i) => ({
    externalId: `${invoice.id}/${payment.id}`,
    bookingDate: today(new Date(payment.receivedDate * 1000)),
    amountCents: cents[i]!,
    counterpartyName: invoice.buyerName,
    description: [...about, 'BTCPay Server,', `${dutchNumber(payment.value)} ${method.currency} tegen EUR ${dutchNumber(method.rate)}`].filter(Boolean).join(' '),
    raw: { invoiceId: invoice.id, paymentId: payment.id, paymentMethodId: method.paymentMethodId, value: payment.value, currency: method.currency, rate: method.rate },
  }));
  // A few satoshi can be less than half a cent; the bank flow has no transactions of 0.
  return { transactions: transactions.filter((t) => t.amountCents !== 0), skipped: null };
}
