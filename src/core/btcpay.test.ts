import { describe, expect, it } from 'vitest';
import { containsDocumentNumber } from './bank-matching';
import { type BtcpayInvoice, BtcpayDataError, btcpayTransactions, cryptoToCents } from './btcpay';

/** 2026-03-10 12:00 in the Netherlands. */
const NOON = 1773140400;

type Payment = BtcpayInvoice['paymentMethods'][number]['payments'][number];
const payment = (p: Partial<Payment> = {}): Payment => ({ id: 'pay-1', receivedDate: NOON, value: '0.00242', status: 'Settled', ...p });
const invoice = (payments: Payment[], over: Partial<BtcpayInvoice> = {}): BtcpayInvoice => ({
  id: 'inv-1',
  status: 'Settled',
  additionalStatus: 'None',
  amount: '121.00',
  currency: 'EUR',
  paymentMethods: [{ paymentMethodId: 'BTC-LN', currency: 'BTC', rate: '50000', payments }],
  reference: '2026-0001',
  itemDescription: null,
  buyerName: 'Voorbeeld BV',
  ...over,
});
const amounts = (i: BtcpayInvoice) => btcpayTransactions(i).transactions.map((t) => t.amountCents);

describe('cryptoToCents', () => {
  it.each([
    ['0.00002628', '46043.5', 121],
    ['0.00242', '50000', 12100],
    ['1', '0.005', 1],
    ['1', '0.0049', 0],
    ['0', '50000', 0],
    // More digits than a float can hold.
    ['12345678.12345678', '1.000000000001', 1234567812],
  ])('%s at %s is %i cents', (value, rate, cents) => {
    expect(cryptoToCents(value, rate)).toBe(cents);
  });
  it.each(['', '-1', '1,5', '1e-8', 'NaN', '.5'])('refuses "%s"', (value) => {
    expect(() => cryptoToCents(value, '1')).toThrow(BtcpayDataError);
    expect(() => cryptoToCents('1', value)).toThrow(BtcpayDataError);
  });
});

describe('btcpayTransactions', () => {
  it('turns a settled payment into a receipt in euros, with the crypto amount and rate kept', () => {
    expect(btcpayTransactions(invoice([payment()]))).toEqual({
      skipped: null,
      transactions: [
        {
          externalId: 'inv-1/pay-1',
          bookingDate: '2026-03-10',
          amountCents: 12100,
          counterpartyName: 'Voorbeeld BV',
          description: '2026-0001 BTCPay Server, 0,00242 BTC tegen EUR 50.000',
          raw: { invoiceId: 'inv-1', paymentId: 'pay-1', paymentMethodId: 'BTC-LN', value: '0.00242', currency: 'BTC', rate: '50000' },
        },
      ],
    });
  });

  it.each([
    ['2026-0001', 'Factuur 2026-0001', 'Factuur 2026-0001 BTCPay'],
    ['ORDER-7', 'Factuur 2026-0001', 'ORDER-7 Factuur 2026-0001 BTCPay'],
    [null, 'Factuur 2026-0001', 'Factuur 2026-0001 BTCPay'],
    [null, null, 'BTCPay'],
  ])('puts number %s and text %s in the description, where the match suggestions look', (reference, itemDescription, start) => {
    const { description } = btcpayTransactions(invoice([payment()], { reference, itemDescription })).transactions[0]!;
    expect(description.startsWith(start)).toBe(true);
    expect(containsDocumentNumber(description, '2026-0001')).toBe(start.includes('2026-0001'));
  });

  it('writes the amount and rate the Dutch way, with every digit', () => {
    const i = invoice([payment({ value: '1234.5' })], { additionalStatus: 'PaidOver' });
    i.paymentMethods[0]!.rate = '1000000.075';
    expect(btcpayTransactions(i).transactions[0]!.description).toContain('BTCPay Server, 1.234,5 BTC tegen EUR 1.000.000,075');
  });

  it('books on the day in the Netherlands', () => {
    expect(btcpayTransactions(invoice([payment({ receivedDate: Date.UTC(2026, 11, 31, 23, 30) / 1000 })])).transactions[0]!.bookingDate).toBe('2027-01-01');
  });

  it.each([
    // The rate and amount BTCPay itself asked for on testnet: the euros divided by the rate, up to a whole satoshi.
    ['its amount', '1.21', '46062.4', '0.00002627', 121],
    ['its amount', '3.63', '46062.4', '0.00007881', 363],
    ['a cent less when a cent less was paid', '121.00', '50000', '0.0024198', 12099],
    ['a cent more when a cent more was paid', '121.00', '50000', '0.0024202', 12101],
    ['what was paid when the invoice has no amount', '0', '50000', '0.0000002', 1],
  ])('an invoice gives %s', (_name, amount, rate, value, cents) => {
    const i = invoice([payment({ value })], { amount });
    i.paymentMethods[0]!.rate = rate;
    expect(amounts(i)).toEqual([cents]);
  });

  it('rounds on the running total, whatever the order in the answer', () => {
    // 40.334 three times is 121.002, and 40.33 three times is a cent short of 121.00.
    const three = ['c', 'a', 'b'].map((id, i) => payment({ id, value: '0.00080668', receivedDate: NOON + [20, 0, 10][i]! }));
    const { transactions } = btcpayTransactions(invoice(three));
    expect(transactions.map((t) => [t.externalId, t.amountCents])).toEqual([['inv-1/a', 4033], ['inv-1/b', 4034], ['inv-1/c', 4033]]);
  });

  it('hides no shortage, and a later payment changes nothing before it', () => {
    // 40.32 + 40.32 + 40.33 = 120.97, exactly.
    const paid = ['0.0008064', '0.0008064', '0.0008066'].map((value, i) => payment({ id: `p${i}`, value, receivedDate: NOON + i }));
    expect(amounts(invoice(paid))).toEqual([4032, 4032, 4033]);
    const uneven = Array.from({ length: 7 }, (_, i) => payment({ id: `p${i}`, value: '0.00080668', receivedDate: NOON + i }));
    for (let n = 1; n < 7; n++) expect(amounts(invoice(uneven)).slice(0, n)).toEqual(amounts(invoice(uneven.slice(0, n))));
  });

  it.each(['PaidPartial', 'PaidOver'])('does not round %s to the amount of the invoice', (additionalStatus) => {
    const status = additionalStatus === 'PaidOver' ? 'Settled' : 'Expired';
    expect(amounts(invoice([payment({ value: '0.0024198' })], { status, additionalStatus }))).toEqual([12099]);
  });

  it('keeps money that came in late', () => {
    expect(amounts(invoice([payment()], { status: 'Expired', additionalStatus: 'PaidLate' }))).toEqual([12100]);
  });

  it.each(['New', 'Processing'])('waits while the invoice is %s', (status) => {
    expect(btcpayTransactions(invoice([payment()], { status }))).toEqual({ transactions: [], skipped: 'open' });
  });

  it('waits while a payment is not settled yet, and leaves out an invalid one', () => {
    expect(btcpayTransactions(invoice([payment(), payment({ id: 'pay-2', status: 'Processing' })]))).toEqual({ transactions: [], skipped: 'open' });
    expect(amounts(invoice([payment(), payment({ id: 'pay-2', status: 'Invalid' })]))).toEqual([12100]);
  });

  it('names an invoice that was marked as settled by hand: nothing was received', () => {
    expect(btcpayTransactions(invoice([], { additionalStatus: 'Marked' }))).toEqual({ transactions: [], skipped: 'no_payment' });
    expect(btcpayTransactions(invoice([], { status: 'Expired' }))).toEqual({ transactions: [], skipped: null });
  });

  it('does not guess a rate for an invoice in another currency', () => {
    expect(btcpayTransactions(invoice([payment()], { currency: 'USD' }))).toEqual({ transactions: [], skipped: 'currency' });
  });

  it('refuses the same payment twice and an unknown status', () => {
    expect(() => btcpayTransactions(invoice([payment(), payment()]))).toThrow(BtcpayDataError);
    expect(() => btcpayTransactions(invoice([payment({ status: 'Other' })]))).toThrow(BtcpayDataError);
    expect(() => btcpayTransactions(invoice([payment()], { status: 'Other' }))).toThrow(BtcpayDataError);
  });
});
