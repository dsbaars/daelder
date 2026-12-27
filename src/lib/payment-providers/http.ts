import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { cleanAddress, inNetworks } from '@/lib/client-ip';
import { mockProviderGet } from './mock';

/**
 * GET requests to a payment provider whose address a user typed in. Only https, only to public addresses, and no
 * redirects, so the setting cannot be used to reach something inside the network of the server (B183). The address
 * is checked at the moment of connecting: a name that resolves to something else a second later does not help.
 * What this does not stop: a machine of your own that has a public address. The most anyone gets to see of it is whether
 * it answers, because only answers in the shape of the provider's API are used.
 */

export class ProviderRequestError extends Error {}

const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

const NOT_PUBLIC = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) NOT_PUBLIC.addSubnet(address, bits, 'ipv4');
// Everything outside 2000::/3 is not public; inside it, these hold an IPv4 address or are for documentation.
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) NOT_PUBLIC.addSubnet(address, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const clean = cleanAddress(address);
  if (!clean) return false;
  return !inNetworks(NOT_PUBLIC, clean) && (isIP(clean) === 4 || inNetworks(PUBLIC_V6, clean));
}

const REFUSED = 'Dit adres hoort bij een privé of lokaal netwerk. Daelder maakt alleen verbinding met een server die op internet bereikbaar is.';

const BROKEN = 'De verbinding met de server is verbroken. Probeer het opnieuw.';

/** The address of a server as typed in: https, no login, query or fragment, and without a slash at the end. */
export function normalizeServerUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ProviderRequestError('Vul het volledige adres van de server in, zoals https://btcpay.voorbeeld.nl.');
  }
  if (url.protocol !== 'https:') throw new ProviderRequestError('Het adres van de server moet met https:// beginnen.');
  if (url.username || url.password || url.search || url.hash) throw new ProviderRequestError('Vul alleen het adres van de server in, zonder inloggegevens of iets achter een ? of #.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new ProviderRequestError(REFUSED);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export interface ProviderResponse {
  status: number;
  body: string;
}
export interface ProviderLimits {
  maxBytes?: number;
  timeoutMs?: number;
}
export type ProviderGet = (url: string, headers: Record<string, string>, limits?: ProviderLimits) => Promise<ProviderResponse>;

/**
 * Always settles, whatever the server does. `allow` and `ca` are for tests only: a server on this computer with its
 * own certificate.
 */
export function httpsGet(url: string, headers: Record<string, string>, options: ProviderLimits & { allow?: (address: string) => boolean; ca?: string } = {}): Promise<ProviderResponse> {
  const allow = options.allow ?? isPublicAddress;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  return new Promise((resolve, reject) => {
    const fail = (message: string) => reject(new ProviderRequestError(message));
    const target = new URL(url);
    if (target.protocol !== 'https:') return fail('Het adres van de server moet met https:// beginnen.');
    const host = target.hostname.replace(/^\[|\]$/g, '');
    // A literal address is never looked up, so it is checked here.
    if (isIP(host) && !allow(host)) return fail(REFUSED);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
    const req = request(
      target,
      {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'Daelder', ...headers },
        agent: false,
        signal: timeout,
        ca: options.ca,
        lookup: (name, opts, done) =>
          lookup(name, { ...opts, all: true }, (error, addresses) => {
            if (error) return done(error, []);
            if (addresses.length === 0 || addresses.some((a) => !allow(a.address))) return done(new ProviderRequestError(REFUSED), []);
            if (opts.all) done(null, addresses);
            else done(null, addresses[0]!.address, addresses[0]!.family);
          }),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          return fail('De server verwijst door naar een ander adres. Vul het adres in waar je uiteindelijk uitkomt.');
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            fail('Het antwoord van de server is te groot.');
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', () => fail(BROKEN));
      },
    );
    req.on('error', (e) => {
      if (e instanceof ProviderRequestError) return reject(e);
      if (timeout.aborted) return fail('De server antwoordt niet op tijd. Probeer het later opnieuw.');
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return fail('De server is niet gevonden. Controleer het adres.');
      if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO/.test(code)) return fail('Het certificaat van de server is niet in orde, dus er is geen veilige verbinding.');
      fail('Er is geen verbinding met de server. Controleer het adres en probeer het opnieuw.');
    });
    // A server that answers 101 gives no response and no error, only this.
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      fail('Dit adres geeft geen antwoord van een betaalprovider. Controleer het adres.');
    });
    // After a normal end or error this does nothing; it is here so that no other way of stopping can keep the caller waiting.
    req.on('close', () => setImmediate(() => fail(BROKEN)));
    req.end();
  });
}

let override: ProviderGet | null = null;
/** Tests only: answers instead of the network. */
export function setProviderGetForTests(get: ProviderGet | null): void {
  override = get;
}
const mocked = () => process.env.PAYMENT_PROVIDER_MOCK === '1' && process.env.NODE_ENV !== 'production';
export const providerGet: ProviderGet = (url, headers, limits) => (override ?? (mocked() ? mockProviderGet : httpsGet))(url, headers, limits);
