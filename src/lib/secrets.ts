import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { env } from '@/env';

/**
 * Encrypts the keys of payment providers before they go into the database (B182): AES-256-GCM with a key derived
 * from SECRETS_KEY in the environment, so a copy of the database or a backup alone does not give them away.
 * `context` names the row a secret belongs to. It is checked, not stored: a secret copied to another row, or to
 * another administration, does not decrypt.
 */

export class SecretsError extends Error {}

const MIN_LENGTH = 32;
const NOT_SET = 'Er is nog geen SECRETS_KEY ingesteld op de server. Zet in .env een regel SECRETS_KEY= met de uitkomst van "openssl rand -hex 32" en start Daelder opnieuw (docs/deploy.md).';

function key(): Buffer {
  const secret = env().SECRETS_KEY?.trim();
  if (!secret) throw new SecretsError(NOT_SET);
  if (secret.length < MIN_LENGTH) throw new SecretsError(`SECRETS_KEY is te kort: gebruik minstens ${MIN_LENGTH} tekens, bijvoorbeeld de uitkomst van "openssl rand -hex 32".`);
  return Buffer.from(hkdfSync('sha256', secret, '', 'daelder payment provider keys v1', 32));
}

/** Throws a SecretsError that says what to do when secrets cannot be kept here. */
export function assertSecretsAvailable(): void {
  key();
}

export function encryptSecret(plain: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv).setAAD(Buffer.from(context, 'utf8'));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

export function decryptSecret(stored: string, context: string): string {
  const k = key();
  const [version, iv, tag, data] = stored.split('.');
  try {
    if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unknown format');
    const decipher = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'), { authTagLength: 16 }).setAAD(Buffer.from(context, 'utf8')).setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretsError('De opgeslagen sleutel is niet te lezen. Waarschijnlijk is SECRETS_KEY gewijzigd. Vul de sleutel van de betaalprovider opnieuw in.');
  }
}
