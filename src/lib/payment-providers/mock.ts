import type { ProviderGet } from './http';

/**
 * A fixed BTCPay Server for e2e (PAYMENT_PROVIDER_MOCK=1), so a test never leaves this computer. Invented data: one
 * settled Lightning payment of EUR 121.00 on 15 June of this year, for the order in MOCK_ORDER. The key with only
 * the letter x is unknown there.
 */
export const MOCK_ORDER = 'E2E-0001';

export const mockProviderGet: ProviderGet = async (address, headers) => {
  const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });
  if (/^token x+$/.test(headers.authorization ?? '')) return json({ code: 'unauthenticated' }, 401);
  const path = new URL(address).pathname;
  if (path.endsWith('/api-keys/current')) return json({ permissions: ['btcpay.store.canviewinvoices', 'btcpay.store.canviewpaymentrequests'] });
  if (path.endsWith('/payment-requests')) return json([]);
  if (!path.endsWith('/invoices')) return json({}, 404);
  const created = Date.UTC(new Date().getUTCFullYear(), 5, 15, 10) / 1000;
  return json([
    {
      id: 'MockInvoice1', status: 'Settled', additionalStatus: 'None', amount: '121.00', currency: 'EUR', createdTime: created, monitoringExpiration: created + 87_300,
      metadata: { orderId: MOCK_ORDER, itemDesc: `Factuur ${MOCK_ORDER}` },
      paymentMethods: [{ paymentMethodId: 'BTC-LN', currency: 'BTC', rate: '50000', payments: [{ id: 'MockPayment1', receivedDate: created + 60, value: '0.00242', status: 'Settled' }] }],
    },
  ]);
};
