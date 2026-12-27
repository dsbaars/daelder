import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type Server, createServer } from 'node:https';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProviderRequestError, httpsGet, isPublicAddress, normalizeServerUrl } from '../../src/lib/payment-providers/http';

describe('isPublicAddress', () => {
  it.each(['1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111', '::ffff:1.1.1.1'])('%s is public', (a) => expect(isPublicAddress(a)).toBe(true));
  it.each([
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.9.9.9', '169.254.169.254', '172.17.0.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', 'fc00::1', 'fe80::1', 'ff02::1', '2002:7f00:1::', '2001:db8::1', 'geen adres', '',
  ])('%s is not', (a) => expect(isPublicAddress(a)).toBe(false));
});

describe('normalizeServerUrl', () => {
  it.each([
    [' https://btcpay.example.test/ ', 'https://btcpay.example.test'],
    ['https://BTCPAY.example.test:8443/pad//', 'https://btcpay.example.test:8443/pad'],
  ])('%s', (input, url) => expect(normalizeServerUrl(input)).toBe(url));
  it.each([
    'btcpay.example.test', 'http://btcpay.example.test', 'ftp://x.test', 'https://user:pass@x.test', 'https://x.test/?a=1', 'https://x.test/#a',
    'https://127.0.0.1', 'https://[::1]', 'https://2130706433', 'https://0x7f.1', 'https://192.168.1.10:8443',
  ])('refuses %s', (input) => expect(() => normalizeServerUrl(input)).toThrow(ProviderRequestError));
});

describe('httpsGet', () => {
  let server: Server;
  let url: string;
  let ca: string;
  let requests = 0;
  const dir = mkdtempSync(path.join(tmpdir(), 'daelder-cert-'));
  const allow = () => true;

  beforeAll(async () => {
    const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    ca = readFileSync(cert, 'utf8');
    server = createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
      requests++;
      if (req.url === '/redirect') return void res.writeHead(302, { location: 'https://127.0.0.1/' }).end();
      if (req.url === '/large') return void res.end('x'.repeat(5000));
      if (req.url === '/slow') return;
      if (req.url === '/switch') return void req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
      if (req.url === '/hang-up') return void req.socket.destroy();
      if (req.url === '/half') return void res.writeHead(200, { 'content-length': '100' }).write('x', () => req.socket.destroy());
      res.writeHead(200).end(JSON.stringify({ authorization: req.headers.authorization, agent: req.headers['user-agent'] }));
    });
    await new Promise<void>((done) => server.listen(0, done));
    url = `https://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true });
  });

  it('sends the headers and returns the answer', async () => {
    const r = await httpsGet(`${url}/`, { authorization: 'token x' }, { allow, ca });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ authorization: 'token x', agent: 'Daelder' });
  });

  it('never connects to a name that resolves to this computer, nor to a literal local address', async () => {
    const before = requests;
    await expect(httpsGet(`${url}/`, {}, { ca })).rejects.toThrow(/privé of lokaal netwerk/);
    await expect(httpsGet(url.replace('localhost', '127.0.0.1'), {}, { ca })).rejects.toThrow(/privé of lokaal netwerk/);
    await expect(httpsGet(url.replace('https', 'http'), {}, { allow })).rejects.toThrow(/https/);
    expect(requests).toBe(before);
  });

  it('follows no redirect, and stops at a certificate that is not trusted, a large answer or a slow server', async () => {
    await expect(httpsGet(`${url}/redirect`, {}, { allow, ca })).rejects.toThrow(/verwijst door/);
    await expect(httpsGet(`${url}/`, {}, { allow })).rejects.toThrow(/certificaat/);
    await expect(httpsGet(`${url}/large`, {}, { allow, ca, maxBytes: 1000 })).rejects.toThrow(/te groot/);
    await expect(httpsGet(`${url}/slow`, {}, { allow, ca, timeoutMs: 200 })).rejects.toThrow(/niet op tijd/);
  });

  it('always comes back, also from a server that switches protocol or hangs up', async () => {
    await expect(httpsGet(`${url}/switch`, {}, { allow, ca, timeoutMs: 1500 })).rejects.toThrow(/geen antwoord van een betaalprovider/);
    await expect(httpsGet(`${url}/hang-up`, {}, { allow, ca, timeoutMs: 1500 })).rejects.toThrow(ProviderRequestError);
    await expect(httpsGet(`${url}/half`, {}, { allow, ca, timeoutMs: 1500 })).rejects.toThrow(/verbroken/);
  });

  it('says that a server was not found', async () => {
    await expect(httpsGet('https://bestaat-niet.invalid/', {})).rejects.toThrow(/niet gevonden|geen verbinding/);
  });
});
