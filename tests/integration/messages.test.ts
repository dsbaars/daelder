import { type MessageFormatElement, TYPE, parse } from '@formatjs/icu-messageformat-parser';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LANGUAGE, LANGUAGE_CODES } from '../../src/core/languages';
import { STANDARD_VAT_CODES } from '../../src/core/seed-data';
import { MESSAGES, translator } from '../../src/i18n/translator';

// Every language has exactly the texts of Dutch, with the same ICU arguments. `Record<Language, Messages>` already
// makes a missing text a type error; what TypeScript does not see is checked here.

type Tree = { [key: string]: string | Tree };

function texts(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(tree)) {
    if (typeof v === 'string') out.set(prefix + k, v);
    else for (const [key, text] of texts(v, `${prefix}${k}.`)) out.set(key, text);
  }
  return out;
}

/** The arguments of a message with their kind, also those inside a plural or select. */
function args(elements: MessageFormatElement[]): string[] {
  const out = elements.flatMap((e): string[] => {
    if (e.type === TYPE.literal || e.type === TYPE.pound) return [];
    const inside = e.type === TYPE.tag ? args(e.children) : e.type === TYPE.select || e.type === TYPE.plural ? Object.values(e.options).flatMap((o) => args(o.value)) : [];
    return [`${TYPE[e.type]} ${e.value}`, ...inside];
  });
  return [...new Set(out)].sort();
}

const source = texts(MESSAGES[DEFAULT_LANGUAGE]);

it('there is one file per language, and no other', () => {
  const files = readdirSync(path.resolve(import.meta.dirname, '../../messages')).sort();
  expect(files).toEqual(LANGUAGE_CODES.map((l) => `${l}.json`).sort());
});

describe.each(LANGUAGE_CODES)('messages/%s.json', (language) => {
  const own = texts(MESSAGES[language]);

  it('has the texts of the source language, no more and no fewer', () => {
    expect([...own.keys()].sort()).toEqual([...source.keys()].sort());
  });

  it('has no empty text, and the arguments of the source language', () => {
    for (const [key, text] of own) {
      expect(text.trim(), key).not.toBe('');
      expect(args(parse(text)), key).toEqual(args(parse(source.get(key) ?? '')));
    }
  });

  it('keeps "btw verlegd", which the law asks for, next to the translation (B157)', () => {
    const { reverseCharge, vatCodes } = MESSAGES[language].invoice;
    for (const text of [reverseCharge, vatCodes.VVERL, vatCodes.VEUD]) expect(text).toMatch(/btw verlegd/i);
  });

  it('refuses a text that is not there or misses an argument, instead of printing its key', () => {
    const t = translator(language, 'invoice') as unknown as (key: string, values?: Record<string, string>) => string;
    expect(() => t('nothing')).toThrow(/MISSING_MESSAGE/);
    expect(() => t('columns')).toThrow();
    expect(() => t('vatId')).toThrow(/FORMATTING_ERROR/);
    expect(t('vatId', { id: '{x} <b> \'\'' })).toContain('{x} <b> \'\'');
  });
});

it('the Dutch names of the VAT codes are those of the standard codes, for every code of a sale', () => {
  const sales = STANDARD_VAT_CODES.filter((c) => c.direction === 'sales');
  expect(MESSAGES.nl.invoice.vatCodes).toEqual(Object.fromEntries(sales.map((c) => [c.code, c.name])));
  expect([...new Set(sales.flatMap((c) => c.invoiceNote ?? []))]).toEqual([MESSAGES.nl.invoice.reverseCharge]);
});
