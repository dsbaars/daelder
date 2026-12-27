import { afterEach, describe, expect, it } from 'vitest';
import { resetEnvForTests } from '../../src/env';
import { SecretsError, assertSecretsAvailable, decryptSecret, encryptSecret } from '../../src/lib/secrets';

const KEY = process.env.SECRETS_KEY;
const withKey = (key: string | undefined) => {
  if (key === undefined) delete process.env.SECRETS_KEY;
  else process.env.SECRETS_KEY = key;
  resetEnvForTests();
};
afterEach(() => withKey(KEY));

describe('secrets', () => {
  it('gives back what was encrypted, and never the same text twice', () => {
    const [a, b] = [encryptSecret('sleutel-é', 'rij 1'), encryptSecret('sleutel-é', 'rij 1')];
    expect(a).toMatch(/^v1\./);
    expect(a).not.toBe(b);
    expect(a).not.toContain('sleutel');
    expect(decryptSecret(a, 'rij 1')).toBe('sleutel-é');
  });

  it('does not decrypt in another row, with another key, or after a change', () => {
    const stored = encryptSecret('geheim', 'rij 1');
    expect(() => decryptSecret(stored, 'rij 2')).toThrow(SecretsError);
    const [v, iv, tag, data] = stored.split('.');
    const other = data!.startsWith('A') ? `B${data!.slice(1)}` : `A${data!.slice(1)}`;
    for (const broken of [[v, iv, tag, other].join('.'), [v, iv, tag!.slice(0, 6), data].join('.'), 'v1.x', 'geheim', '']) expect(() => decryptSecret(broken, 'rij 1')).toThrow(SecretsError);
    withKey('another-key-another-key-another-key-1');
    expect(() => decryptSecret(stored, 'rij 1')).toThrow(/Vul de sleutel van de betaalprovider opnieuw in/);
  });

  it('says what to do without a key, with an empty one or one that is too short', () => {
    for (const key of [undefined, '', '  ']) {
      withKey(key);
      expect(() => assertSecretsAvailable()).toThrow(/openssl rand/);
    }
    withKey('kort');
    expect(() => encryptSecret('x', 'y')).toThrow(/te kort/);
  });
});
