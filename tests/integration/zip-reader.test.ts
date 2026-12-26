import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ZipError, type ZipLimits, createZip, openZip } from '../../src/lib/zip';

// An uploaded zip is untrusted: openZip believes nothing the archive says about itself.

const LIMITS: ZipLimits = { maxFiles: 10, maxFileBytes: 3_000_000, maxTotalBytes: 5_000_000, maxRatio: 100 };
const text = (s: string) => new TextEncoder().encode(s);
const zip = (files: Record<string, string | Uint8Array>) => Buffer.from(createZip(Object.entries(files).map(([name, data]) => ({ name, data: typeof data === 'string' ? text(data) : data }))));
/** The first central directory record. */
const central = (b: Buffer) => b.readUInt32LE(b.length - 22 + 16);

const open = (b: Uint8Array, limits: Partial<ZipLimits> = {}) => openZip(b, { ...LIMITS, ...limits });
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ZipError);
    return (e as Error).message;
  }
  throw new Error('not refused');
};
const readRefusal = async (b: Uint8Array, limits: Partial<ZipLimits> = {}): Promise<string> => {
  const e: unknown = await open(b, limits)[0]!.read().catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ZipError);
  return (e as Error).message;
};

describe('openZip', () => {
  it('reads packed and stored files and leaves out folders', async () => {
    const b = zip({ 'map/a.xml': 'a'.repeat(5000), 'b.xml': 'b', 'map/é.xml': 'c' });
    const files = open(b);
    expect(files.map((f) => f.name)).toEqual(['map/a.xml', 'b.xml', 'map/é.xml']);
    expect(new TextDecoder().decode(await files[0]!.read())).toBe('a'.repeat(5000));
    expect(new TextDecoder().decode(await files[1]!.read())).toBe('b');
    expect(open(zip({ 'map/': '' }))).toEqual([]);
    expect(open(zip({}))).toEqual([]);
  });

  it('refuses what is no zip, is cut off or has something after the end', () => {
    const b = zip({ 'a.xml': 'hallo' });
    for (const x of [text(''), text('geen zip, maar wel lang genoeg om te lezen'), b.subarray(0, b.length - 5), Buffer.concat([b, text('x')]), Buffer.concat([text('x'), b])]) expect(refusal(() => open(x))).toMatch(/geldig|beschadigd/);
  });

  it('refuses unsafe names', () => {
    for (const name of ['../a.xml', 'map/../../a.xml', '/etc/a.xml', 'C:/a.xml', '..\\a.xml', 'a\u0000.xml']) {
      const safe = 'x'.repeat(Buffer.byteLength(name));
      const b = zip({ [safe]: 'hallo' });
      const at = central(b);
      Buffer.from(name).copy(b, at + 46);
      Buffer.from(name).copy(b, 30);
      expect(refusal(() => open(b)), name).toMatch(/ongeldige naam/);
    }
  });

  it('refuses too many files, before unpacking anything', () => {
    expect(refusal(() => open(zip(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`${i}.xml`, 'x'])))))).toMatch(/meer dan 10/);
  });

  it('stops at the real size of one file, of everything together and at the ratio', async () => {
    const noise = Uint8Array.from({ length: 2_000_000 }, (_, i) => (Math.imul(i, 2654435761) >>> 13) & 0xff);
    expect(await readRefusal(zip({ 'a.xml': noise }), { maxFileBytes: 1_999_999 })).toMatch(/te groot/);
    expect(await readRefusal(zip({ 'bom.xml': new Uint8Array(2_500_000) }))).toMatch(/te groot/);
    const files = open(zip({ 'a.xml': noise, 'b.xml': noise.slice().reverse(), 'c.xml': noise.map((n) => n ^ 1) }), { maxRatio: 1000 });
    await files[0]!.read();
    await files[1]!.read();
    await expect(files[2]!.read()).rejects.toThrow(/te groot/);
  });

  it('counts several archives together when they share the count', async () => {
    const noise = Uint8Array.from({ length: 2_000_000 }, (_, i) => (Math.imul(i, 2654435761) >>> 13) & 0xff);
    const unpacked = { bytes: 0 };
    const files = [1, 2, 3].map((n) => openZip(zip({ 'a.xml': noise.map((x) => x ^ n) }), LIMITS, unpacked)[0]!);
    await files[0]!.read();
    await files[1]!.read();
    expect(unpacked.bytes).toBe(4_000_000);
    await expect(files[2]!.read()).rejects.toThrow(/te groot/);
  });

  it('does not believe the size the archive gives', async () => {
    const b = zip({ 'bom.xml': new Uint8Array(50_000_000) });
    const at = central(b);
    b.writeUInt32LE(1000, at + 24);
    b.writeUInt32LE(1000, 22);
    expect(await readRefusal(b)).toMatch(/groter dan het zipbestand zegt/);
    const smaller = zip({ 'a.xml': 'a'.repeat(1000) });
    smaller.writeUInt32LE(2000, central(smaller) + 24);
    expect(await readRefusal(smaller)).toMatch(/beschadigd/);
  });

  it('refuses a wrong checksum, encryption, another method and zip64', async () => {
    const change = (fn: (b: Buffer, at: number) => void) => {
      const b = zip({ 'a.xml': 'a'.repeat(1000) });
      fn(b, central(b));
      return b;
    };
    expect(await readRefusal(change((b, at) => b.writeUInt32LE(1, at + 16)))).toMatch(/beschadigd/);
    expect(await readRefusal(change((b, at) => b.writeUInt16LE(0x0801, at + 8)))).toMatch(/wachtwoord/);
    expect(await readRefusal(change((b, at) => b.writeUInt16LE(14, at + 10)))).toMatch(/niet wordt gelezen/);
    expect(refusal(() => open(change((b, at) => b.writeUInt32LE(0xffffffff, at + 24))))).toMatch(/te groot/);
    expect(refusal(() => open(change((b) => b.writeUInt16LE(1, b.length - 22 + 4))))).toMatch(/delen/);
  });

  it('refuses files that lie over each other: a small archive that unpacks to very much', () => {
    // Two entries in the directory that both point at the same data.
    const body = deflateRawSync(Buffer.alloc(1000));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(1, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(Buffer.alloc(1000)), 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(1000, 24);
    entry.writeUInt16LE(1, 28);
    const name = Buffer.from('a');
    const data = Buffer.concat([local, name, body]);
    const directory = Buffer.concat([entry, name, entry, name]);
    const tail = Buffer.alloc(22);
    tail.writeUInt32LE(0x06054b50, 0);
    tail.writeUInt16LE(2, 8);
    tail.writeUInt16LE(2, 10);
    tail.writeUInt32LE(directory.length, 12);
    tail.writeUInt32LE(data.length, 16);
    expect(refusal(() => open(Buffer.concat([data, directory, tail])))).toMatch(/beschadigd/);
  });
});
