import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

/** A mail server on this computer for the tests: keeps what it gets and sends nothing on. */

export interface SmtpServerOptions {
  port?: number;
  /** TLS from the first byte. */
  secure?: boolean;
  /** Offers STARTTLS. */
  starttls?: boolean;
  certificate?: { key: string; cert: string };
  /** The only login that is accepted. */
  login?: { user: string; pass: string };
  /** Answers 5xx to this command. */
  refuse?: 'MAIL' | 'RCPT' | 'DATA' | 'message';
  /** Breaks the connection: before the greeting, at the command DATA, or after the whole message without an answer. */
  drop?: 'greeting' | 'DATA' | 'message';
  /** Waits this long before it accepts a message. */
  delayMs?: number;
}

export interface ReceivedMail {
  from: string;
  to: string[];
  raw: string;
  encrypted: boolean;
}

export interface SmtpServer {
  port: number;
  received: ReceivedMail[];
  /** Every command, with the text of a login; to check what an unencrypted server never gets to see. */
  commands: string[];
  options: SmtpServerOptions;
  close(): Promise<void>;
}

export async function startSmtpServer(options: SmtpServerOptions = {}): Promise<SmtpServer> {
  const received: ReceivedMail[] = [];
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const secureOptions = () => ({ isServer: true, key: options.certificate!.key, cert: options.certificate!.cert });
  const result = { received, commands, options } as SmtpServer;

  const session = (first: net.Socket, startEncrypted: boolean) => {
    let encrypted = startEncrypted;
    let socket = first;
    let buffer = '';
    let inMessage = false;
    let login = false;
    let from = '';
    let to: string[] = [];
    const o = result.options;
    const say = (line: string) => socket.write(`${line}\r\n`);
    const command = (line: string) => {
      commands.push(line);
      if (login) {
        login = false;
        return checkLogin(line);
      }
      const verb = line.split(/[ :]/)[0]!.toUpperCase();
      const refused = (what: string) => o.refuse === what && (say(`550 5.1.1 <${to[0] ?? 'x'}> refused`), true);
      if (verb === 'EHLO') {
        const extensions = ['localhost', ...(o.starttls && !encrypted ? ['STARTTLS'] : []), ...(o.login ? ['AUTH PLAIN'] : []), '8BITMIME'];
        extensions.forEach((e, i) => say(`250${i === extensions.length - 1 ? ' ' : '-'}${e}`));
      } else if (verb === 'HELO' || verb === 'RSET' || verb === 'NOOP') say('250 ok');
      else if (verb === 'STARTTLS' && o.starttls) {
        socket.write('220 go ahead\r\n');
        socket.removeListener('data', onData);
        const upgraded = new tls.TLSSocket(socket, secureOptions());
        upgraded.on('error', () => undefined);
        encrypted = true;
        socket = upgraded;
        upgraded.on('data', onData);
      } else if (verb === 'AUTH' && o.login) {
        const initial = line.split(' ')[2];
        if (initial) checkLogin(initial);
        else {
          login = true;
          say('334 ');
        }
      } else if (verb === 'MAIL') {
        from = /<(.*?)>/.exec(line)?.[1] ?? '';
        to = [];
        if (!refused('MAIL')) say('250 ok');
      } else if (verb === 'RCPT') {
        to.push(/<(.*?)>/.exec(line)?.[1] ?? '');
        if (!refused('RCPT')) say('250 ok');
      } else if (verb === 'DATA') {
        if (o.drop === 'DATA') return void socket.destroy();
        if (refused('DATA')) return;
        inMessage = true;
        say('354 go ahead');
      } else if (verb === 'QUIT') {
        say('221 bye');
        socket.end();
      } else say('502 unknown');
    };
    const checkLogin = (encoded: string) => {
      const [, user, pass] = Buffer.from(encoded, 'base64').toString().split('\0');
      say(user === result.options.login?.user && pass === result.options.login?.pass ? '235 ok' : '535 5.7.8 wrong login');
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        if (inMessage) {
          const end = buffer.startsWith('.\r\n') ? 0 : buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buffer.slice(0, end).replace(/^\.\./gm, '.');
          buffer = buffer.slice(end + (buffer.startsWith('.\r\n') ? 3 : 5));
          inMessage = false;
          if (o.drop === 'message') {
            received.push({ from, to, raw, encrypted });
            return void socket.destroy();
          }
          if (o.refuse === 'message') {
            say('554 5.7.1 refused');
            continue;
          }
          const accept = () => {
            received.push({ from, to, raw, encrypted });
            if (!socket.destroyed) say('250 2.0.0 accepted');
          };
          if (o.delayMs) setTimeout(accept, o.delayMs);
          else accept();
          continue;
        }
        const line = buffer.indexOf('\r\n');
        if (line < 0) return;
        const text = buffer.slice(0, line);
        buffer = buffer.slice(line + 2);
        command(text);
      }
    };
    socket.on('error', () => undefined);
    if (o.drop === 'greeting') return void socket.destroy();
    socket.on('data', onData);
    say('220 localhost test server');
  };

  const server = options.secure ? tls.createServer(secureOptions(), (s) => session(s, true)) : net.createServer((s) => session(s, false));
  server.on('tlsClientError', () => undefined);
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('error', () => undefined);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  result.port = (server.address() as AddressInfo).port;
  result.close = () =>
    new Promise((resolve) => {
      sockets.forEach((s) => s.destroy());
      server.close(() => resolve());
    });
  return result;
}

/** A private certificate authority with a certificate for `host`, made for one test run. */
export function makeCertificates(host = 'localhost'): { ca: string; caFile: string; server: { key: string; cert: string }; otherHost: { key: string; cert: string }; remove: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'daelder-smtp-'));
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
  const key = (name: string) => run('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', name);
  key('ca.key');
  writeFileSync(path.join(dir, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Test authority\n[ext]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n');
  run('req', '-x509', '-new', '-key', 'ca.key', '-days', '2', '-config', 'ca.cnf', '-out', 'ca.pem');
  const leaf = (name: string, forHost: string) => {
    key(`${name}.key`);
    writeFileSync(path.join(dir, `${name}.cnf`), `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=${forHost}\n`);
    writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=DNS:${forHost}\nextendedKeyUsage=serverAuth\n`);
    run('req', '-new', '-key', `${name}.key`, '-config', `${name}.cnf`, '-out', `${name}.csr`);
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', String(Date.now()), '-days', '2', '-extfile', `${name}.ext`, '-out', `${name}.pem`);
    return { key: run('pkey', '-in', `${name}.key`), cert: run('x509', '-in', `${name}.pem`) };
  };
  const caFile = path.join(dir, 'ca.pem');
  return { ca: run('x509', '-in', 'ca.pem'), caFile, server: leaf('server', host), otherHost: leaf('other', 'other.example.com'), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The text and headers of a received message, decoded. */
export function readMail(raw: string): { headers: string; text: string; attachments: { filename: string; bytes: Buffer }[] } {
  const [head = ''] = raw.split('\r\n\r\n', 1);
  const headers = head.replace(/\r\n[ \t]+/g, ' ');
  const decode = (part: string): Buffer => {
    const split = part.indexOf('\r\n\r\n');
    const h = part.slice(0, split);
    const body = part.slice(split + 4);
    if (/transfer-encoding: base64/i.test(h)) return Buffer.from(body, 'base64');
    if (/transfer-encoding: quoted-printable/i.test(h)) return Buffer.from(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x: string) => String.fromCharCode(parseInt(x, 16))), 'latin1');
    return Buffer.from(body, 'latin1');
  };
  const boundary = /boundary="([^"]+)"/.exec(headers)?.[1];
  const parts = boundary ? raw.split(`--${boundary}`).slice(1, -1).map((p) => p.replace(/^\r\n/, '').replace(/\r\n$/, '')) : [raw];
  const text = parts.find((p) => /content-type: text\/plain/i.test(p));
  const attachments = parts.filter((p) => /content-disposition: attachment/i.test(p)).map((p) => ({ filename: /filename="?([^"\r\n;]+)/.exec(p)?.[1] ?? '', bytes: decode(p) }));
  const subject = headers.replace(/=\?UTF-8\?(Q|B)\?([^?]*)\?=\s*/gi, (_, kind: string, v: string) =>
    kind.toUpperCase() === 'B' ? Buffer.from(v, 'base64').toString() : Buffer.from(v.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/g, (__, x: string) => String.fromCharCode(parseInt(x, 16))), 'latin1').toString(),
  );
  return { headers: subject, text: text ? decode(text).toString('utf8').replace(/\r\n/g, '\n') : '', attachments };
}
