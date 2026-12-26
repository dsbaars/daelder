import { EU_COUNTRIES } from './purchase';
import { isValidIban } from './xaf';

/** The highest QR version (69 modules) of the standard; with error correction level M it holds SEPA_QR_MAX_BYTES. */
export const SEPA_QR_MAX_VERSION = 13;
export const SEPA_QR_MAX_BYTES = 331;

/** Printed below the code, unless the user wrote another text or none. */
export const SEPA_QR_DEFAULT_TEXT = 'Scan met je bank-app, als je bank dit ondersteunt';
export const SEPA_QR_MAX_TEXT = 100;

const MAX_NAME = 70;
const MAX_REMITTANCE = 140;
const MAX_CENTS = 99_999_999_999;

export interface SepaQrInput {
  /** The account holder as printed on the invoice. */
  name: string;
  iban: string | null;
  amountCents: number;
  invoiceNumber: string;
}

/** Without a BIC the standard only allows accounts in the EEA: the EU, Iceland, Liechtenstein and Norway. */
const inEea = (iban: string) => EU_COUNTRIES.has(iban.slice(0, 2)) || ['IS', 'LI', 'NO'].includes(iban.slice(0, 2));

/** Whether `s` fits in one element. Characters are counted, not bytes; a line break would start the next element. */
const fits = (s: string, max: number) => s.trim() !== '' && [...s].length <= max && !/\p{Cc}/u.test(s);

/**
 * The text of a SEPA QR code (EPC069-12 version 3.1, B152), or null when the standard does not allow a
 * code for these details. It never throws: an invoice without a code is still a complete invoice.
 */
export function sepaQrPayload({ name, iban, amountCents, invoiceNumber }: SepaQrInput): string | null {
  if (!iban || !isValidIban(iban) || !inEea(iban)) return null;
  if (!fits(name, MAX_NAME) || !fits(invoiceNumber, MAX_REMITTANCE)) return null;
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > MAX_CENTS) return null;
  const digits = String(amountCents).padStart(3, '0');
  const payload = [
    'BCD', // service tag
    '002', // version: the BIC is optional
    '1', // UTF-8
    'SCT', // SEPA Credit Transfer
    '', // BIC
    name,
    iban,
    `EUR${digits.slice(0, -2)}.${digits.slice(-2)}`,
    '', // purpose
    '', // structured reference: only one of the two kinds of remittance information is allowed
    invoiceNumber, // the last element, so nothing follows it
  ].join('\n');
  return new TextEncoder().encode(payload).length <= SEPA_QR_MAX_BYTES ? payload : null;
}
