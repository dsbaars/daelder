import { describe, expect, it } from 'vitest';
import { type SepaQrInput, sepaQrPayload } from './sepa-qr';

// EPC069-12 version 3.1, section 2 (B152). Invented names, numbers and amounts.

const invoice: SepaQrInput = { name: 'Voorbeeld Studio', iban: 'NL91ABNA0417164300', amountCents: 24200, invoiceNumber: '2026-0001' };
const payload = (over: Partial<SepaQrInput> = {}) => sepaQrPayload({ ...invoice, ...over });
const field = (n: number, over: Partial<SepaQrInput> = {}) => payload(over)?.split('\n')[n];

describe('the text of a SEPA QR code', () => {
  it('has the elements of the standard in order, separated by LF and without one at the end', () => {
    expect(payload()).toBe('BCD\n002\n1\nSCT\n\nVoorbeeld Studio\nNL91ABNA0417164300\nEUR242.00\n\n\n2026-0001');
  });

  it('writes the amount from whole cents, with a point and without thousands separators', () => {
    expect(field(7, { amountCents: 1 })).toBe('EUR0.01');
    expect(field(7, { amountCents: 10 })).toBe('EUR0.10');
    expect(field(7, { amountCents: 123456789 })).toBe('EUR1234567.89');
    expect(field(7, { amountCents: 99_999_999_999 })).toBe('EUR999999999.99');
  });

  it('gives no code for an amount outside 0.01 to 999999999.99', () => {
    for (const amountCents of [0, -1, -24200, 100_000_000_000, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(payload({ amountCents }), String(amountCents)).toBeNull();
  });

  it('allows a name of 70 characters, counted as characters and not as bytes', () => {
    expect(field(5, { name: 'a'.repeat(70) })).toBe('a'.repeat(70));
    expect(payload({ name: 'a'.repeat(71) })).toBeNull();
    expect(field(5, { name: 'é'.repeat(70) })).toBe('é'.repeat(70));
    expect(field(5, { name: '𝒜'.repeat(40) })).toBe('𝒜'.repeat(40));
  });

  it('gives no code without a name, IBAN or invoice number', () => {
    expect(payload({ name: ' ' })).toBeNull();
    expect(payload({ iban: null })).toBeNull();
    expect(payload({ iban: '' })).toBeNull();
    expect(payload({ invoiceNumber: '' })).toBeNull();
  });

  it('gives no code for an IBAN with a wrong check number', () => {
    expect(payload({ iban: 'NL92ABNA0417164300' })).toBeNull();
  });

  it('gives no code for an account outside the EEA, which needs a BIC', () => {
    expect(field(6, { iban: 'DE89370400440532013000' })).toBe('DE89370400440532013000');
    expect(field(6, { iban: 'NO9386011117947' })).toBe('NO9386011117947');
    expect(payload({ iban: 'CH9300762011623852957' })).toBeNull();
    expect(payload({ iban: 'GB29NWBK60161331926819' })).toBeNull();
  });

  it('gives no code when a line break would shift the elements', () => {
    expect(payload({ name: 'Voorbeeld\nStudio' })).toBeNull();
    expect(payload({ name: 'Voorbeeld\rStudio' })).toBeNull();
    expect(payload({ invoiceNumber: '2026\n0001' })).toBeNull();
  });

  it('allows a description of 140 characters', () => {
    expect(field(10, { invoiceNumber: '1'.repeat(140) })).toBe('1'.repeat(140));
    expect(payload({ invoiceNumber: '1'.repeat(141) })).toBeNull();
  });

  it('allows 331 bytes in UTF-8 and not one more', () => {
    const name = '€'.repeat(70);
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const room = 331 - bytes(payload({ name, invoiceNumber: '1' })!) + 1;
    expect(bytes(payload({ name, invoiceNumber: '1'.repeat(room) })!)).toBe(331);
    expect(payload({ name, invoiceNumber: '1'.repeat(room + 1) })).toBeNull();
  });
});
