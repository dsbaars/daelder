/**
 * The languages an invoice can be in: the only list there is. A new language is a line here, a file in messages/
 * and its tests, without a migration (see CONTRIBUTING.md). The texts are not here, because they need a library.
 */
export const DATE_NOTATIONS = ['long', 'numeric', 'iso'] as const;
export type DateNotation = (typeof DATE_NOTATIONS)[number];

interface LanguageDef {
  /** In the language itself. */
  name: string;
  /** For what Intl knows: names of months and countries. */
  locale: string;
  /** Notation of numbers, not taken from Intl: a printed invoice must not change with a Node version. */
  thousands: string;
  decimal: string;
  /** What follows the number of a percentage. */
  percent: string;
  /** dd, mm and yyyy are replaced. */
  numericDate: string;
  /** Until the owner chooses another one. */
  defaultDateNotation: DateNotation;
}

export const LANGUAGES = {
  nl: { name: 'Nederlands', locale: 'nl-NL', thousands: '.', decimal: ',', percent: '%', numericDate: 'dd-mm-yyyy', defaultDateNotation: 'numeric' },
  // Long, because 03/04/2026 can also be read as 4 March.
  en: { name: 'English', locale: 'en-GB', thousands: ',', decimal: '.', percent: '%', numericDate: 'dd/mm/yyyy', defaultDateNotation: 'long' },
} as const satisfies Record<string, LanguageDef>;

export type Language = keyof typeof LANGUAGES;
export const LANGUAGE_CODES = Object.keys(LANGUAGES) as [Language, ...Language[]];
export const DEFAULT_LANGUAGE: Language = 'nl';
