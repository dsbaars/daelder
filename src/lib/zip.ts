import { promisify } from 'node:util';
import { crc32, deflateRawSync, inflateRaw } from 'node:zlib';

/**
 * A minimal zip writer (PKWARE APPNOTE 6.3, no zip64): deflate when it helps, otherwise store.
 * UTF-8 names (flag bit 11). Enough for exports of a small administration; larger archives are refused.
 * The reader below is for uploads (B161).
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Modification time; defaults to 1980-01-01 so the same content gives the same bytes. */
  modifiedAt?: Date;
}

const MAX = 0xffffffff;

function dosDateTime(d: Date | undefined): { time: number; date: number } {
  if (!d || d.getUTCFullYear() < 1980) return { time: 0, date: (0 << 9) | (1 << 5) | 1 };
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

export function createZip(entries: readonly ZipEntry[]): Uint8Array {
  if (entries.length >= 0xffff) throw new Error('Too many files for a zip without zip64');
  const names = new Set<string>();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    if (!e.name || e.name.startsWith('/') || e.name.split('/').includes('..')) throw new Error(`Invalid zip entry name: ${e.name}`);
    if (names.has(e.name)) throw new Error(`Duplicate zip entry name: ${e.name}`);
    names.add(e.name);
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    if (raw.length > MAX || body.length > MAX || offset > MAX) throw new Error('Export too large for a zip without zip64');
    const crc = crc32(raw) >>> 0;
    const { time, date } = dosDateTime(e.modifiedAt);
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra length, comment length, disk number, internal and external attributes: 0
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  if (offset > MAX || cd.length > MAX) throw new Error('Export too large for a zip without zip64');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}

// ===== Reading =====

export class ZipError extends Error {}

export interface ZipLimits {
  /** Files in the archive, folders included. */
  maxFiles: number;
  /** Unpacked size of one file. */
  maxFileBytes: number;
  /** Unpacked size of everything that is read together, also from other archives with the same `unpacked`. */
  maxTotalBytes: number;
  /** Unpacked against packed size, for files of more than 1 MB. */
  maxRatio: number;
}

export interface ZipFile {
  /** The path in the archive, only to show. Never a place to write to. */
  name: string;
  /** Unpacks the file and checks its real size and checksum. Throws ZipError when something is wrong with this file. */
  read: () => Promise<Uint8Array>;
}

const inflate = promisify(inflateRaw);
const RATIO_FROM_BYTES = 1024 * 1024;

/** The end record, at the very end apart from its own comment: anything after it makes two readers disagree. */
function endRecord(buf: Buffer): number {
  for (let at = buf.length - 22; at >= Math.max(0, buf.length - 22 - 0xffff); at--) {
    if (buf.readUInt32LE(at) === 0x06054b50 && at + 22 + buf.readUInt16LE(at + 20) === buf.length) return at;
  }
  throw new ZipError('Dit is geen geldig zipbestand.');
}

function safeName(raw: Buffer, utf8: boolean): string {
  // Old Windows software writes backslashes.
  const name = new TextDecoder(utf8 ? 'utf-8' : 'latin1').decode(raw).replaceAll('\\', '/');
  // eslint-disable-next-line no-control-regex -- control characters in a file name are the point
  if (name === '' || name.length > 500 || /[\u0000-\u001f\u007f]/.test(name) || /^(\/|[A-Za-z]:)/.test(name) || name.split('/').includes('..')) {
    throw new ZipError('Het zipbestand heeft een bestand met een ongeldige naam.');
  }
  return name;
}

/**
 * Opens a zip that somebody uploaded, without trusting anything it says about itself. The structure is checked first:
 * no encryption, no zip64, no parts, every file inside the archive and none over another. Nothing is unpacked until
 * `read`, which stops at the limits on the real size, whatever size the archive gives. Folders are left out.
 * `unpacked` counts what was read; give several archives the same one to share the limit.
 */
export function openZip(bytes: Uint8Array, limits: ZipLimits, unpacked = { bytes: 0 }): ZipFile[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) throw new ZipError('Dit is geen geldig zipbestand.');
  const end = endRecord(buf);
  const count = buf.readUInt16LE(end + 10);
  const size = buf.readUInt32LE(end + 12);
  const start = buf.readUInt32LE(end + 16);
  if (buf.readUInt16LE(end + 4) !== 0 || buf.readUInt16LE(end + 6) !== 0 || buf.readUInt16LE(end + 8) !== count) throw new ZipError('Een zipbestand in delen wordt niet gelezen.');
  if (count === 0xffff || size === MAX || start === MAX) throw new ZipError('Dit zipbestand is te groot.');
  if (count > limits.maxFiles) throw new ZipError(`Het zipbestand heeft meer dan ${limits.maxFiles} bestanden.`);
  if (start + size !== end) throw new ZipError('Dit is geen geldig zipbestand.');

  const damaged = () => new ZipError('Het zipbestand is beschadigd.');
  const ranges: { from: number; to: number }[] = [];
  const files: ZipFile[] = [];
  let p = start;
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || buf.readUInt32LE(p) !== 0x02014b50) throw damaged();
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const packed = buf.readUInt32LE(p + 20);
    const declared = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const next = p + 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (next > end) throw damaged();
    const rawName = buf.subarray(p + 46, p + 46 + nameLength);
    const name = safeName(rawName, (flags & 0x0800) !== 0);
    if (packed === MAX || declared === MAX || local === MAX) throw new ZipError('Dit zipbestand is te groot.');
    if (local + 30 > start || buf.readUInt32LE(local) !== 0x04034b50 || !buf.subarray(local + 30, local + 30 + buf.readUInt16LE(local + 26)).equals(rawName)) throw damaged();
    const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (from + packed > start) throw damaged();
    ranges.push({ from: local, to: from + packed });
    p = next;
    if (name.endsWith('/')) continue;
    const read = async (): Promise<Uint8Array> => {
      if ((flags & 0x0001) !== 0) throw new ZipError('Een bestand met een wachtwoord wordt niet gelezen.');
      if (method !== 0 && method !== 8) throw new ZipError('Dit bestand is ingepakt op een manier die niet wordt gelezen.');
      const allowed = Math.min(limits.maxFileBytes, limits.maxTotalBytes - unpacked.bytes, packed > 0 ? Math.max(RATIO_FROM_BYTES, packed * limits.maxRatio) : 0);
      if (declared > allowed) throw new ZipError('Het uitgepakte bestand is te groot.');
      const body = buf.subarray(from, from + packed);
      let data: Buffer;
      if (method === 0) data = body;
      else {
        try {
          // One byte more than the archive says is enough to see that it lies.
          data = await inflate(body, { maxOutputLength: declared + 1 });
        } catch (e) {
          throw (e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? new ZipError('Het bestand is groter dan het zipbestand zegt.') : damaged();
        }
      }
      if (data.length !== declared || crc32(data) >>> 0 !== crc) throw damaged();
      unpacked.bytes += data.length;
      return new Uint8Array(data);
    };
    files.push({ name, read });
  }
  if (p !== end) throw damaged();
  ranges.sort((a, b) => a.from - b.from);
  if (ranges.some((r, i) => i > 0 && r.from < ranges[i - 1]!.to)) throw damaged();
  return files;
}
