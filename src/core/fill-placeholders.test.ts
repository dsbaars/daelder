import { describe, expect, it } from 'vitest';
import { fillPlaceholders } from './fill-placeholders';

const values = new Map<string, string | null>([['klant', 'Voorbeeld BV'], ['iban', null], ['bedrijfsnaam', '{klant} & {iban}']]);

describe('fillPlaceholders', () => {
  it('fills in every occurrence', () => {
    expect(fillPlaceholders('{klant}, dag {klant}', values)).toEqual({ text: 'Voorbeeld BV, dag Voorbeeld BV', unknown: [], open: [] });
  });
  it('leaves an unknown name and one without a value as typed, and names them once', () => {
    expect(fillPlaceholders('{Klant} {klant naam} {Klant} {iban}', values)).toEqual({ text: '{Klant} {klant naam} {Klant} {iban}', unknown: ['Klant', 'klant naam'], open: ['iban'] });
  });
  it('never searches a filled-in value for placeholders', () => {
    expect(fillPlaceholders('{bedrijfsnaam}', values)).toEqual({ text: '{klant} & {iban}', unknown: [], open: [] });
  });
  it('leaves loose braces and the patterns of a replacement alone', () => {
    expect(fillPlaceholders('{ en } {} {a\nb}', values)).toMatchObject({ text: '{ en } {} {a\nb}', unknown: [' en '] });
    expect(fillPlaceholders('{x}', new Map([['x', "$& $1 $' $$"]])).text).toBe("$& $1 $' $$");
  });
});
