import { type IntlError, createTranslator } from 'use-intl/core';
import { LANGUAGES, type Language } from '@/core/languages';
import en from '../../messages/en.json';
import nl from '../../messages/nl.json';

/**
 * The texts per language: ICU messages in messages/<language>.json, in the layout that next-intl uses too. Dutch is
 * the source, so a language that misses one of its texts is a type error; tests/integration/messages.test.ts checks the rest.
 */
export type Messages = typeof nl;

export const MESSAGES: Record<Language, Messages> = { nl, en };

/** The library prints the key of a text that fails. On an invoice that must be an error. */
function fail(error: IntlError): never {
  throw error;
}

export function translator<N extends keyof Messages>(language: Language, namespace: N) {
  return createTranslator<Messages, N>({ locale: LANGUAGES[language].locale, messages: MESSAGES[language], namespace, onError: fail, getMessageFallback: ({ error }) => fail(error) });
}
