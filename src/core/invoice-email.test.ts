import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EMAIL_TEXTS,
  type DebtorsBooking,
  EMAIL_KINDS,
  EMAIL_LANGUAGES,
  EXAMPLE_VALUES,
  type EmailSubject,
  MAX_BODY,
  MAX_SUBJECT,
  SENDING_TIMEOUT_MS,
  emailRefusal,
  emailTemplateErrors,
  emailTextErrors,
  fillEmailText,
  isEmailAddress,
  nextReminder,
  normalizeEmailText,
  oneLine,
  placeholdersFor,
  settledByPayment,
  shownStatus,
} from './invoice-email';

describe('texts and placeholders', () => {
  it('has a default for every kind that can be saved and leaves nothing open', () => {
    for (const language of EMAIL_LANGUAGES) {
      for (const kind of EMAIL_KINDS) {
        const text = DEFAULT_EMAIL_TEXTS[language][kind];
        expect(emailTemplateErrors(kind, text), kind).toEqual([]);
        const filled = fillEmailText(kind, text, EXAMPLE_VALUES);
        expect(filled.open, kind).toEqual([]);
        expect(filled.subject + filled.body, kind).not.toMatch(/[{}]/);
      }
    }
  });
  it('asks only for the open amount in a reminder (B176)', () => {
    for (const kind of ['reminder_first', 'reminder_second', 'reminder_final'] as const) {
      const { body } = DEFAULT_EMAIL_TEXTS.nl[kind];
      expect(body).toContain('{openstaand}');
      expect(body).not.toMatch(/kosten|rente|incasso|deurwaarder|totaal/i);
    }
  });
  it('fills in the values', () => {
    const text = { subject: '{klant} {factuurnummer}', body: 'Beste {contactpersoon}, factuur {factuurnummer} van {totaal} is op {vervaldatum} vervallen. Nog {openstaand}, {dagen_te_laat} dagen, {iban}.' };
    expect(fillEmailText('reminder_first', text, { ...EXAMPLE_VALUES, openCents: 21050 })).toEqual({
      subject: 'Voorbeeld BV 2026-0001',
      body: 'Beste J. Jansen, factuur 2026-0001 van EUR 1.210,00 is op 14-02-2026 vervallen. Nog EUR 210,50, 10 dagen, NL91ABNA0417164300.',
      open: [],
    });
  });
  it('uses the name of the customer without a contact person', () => {
    for (const contactPerson of [null, '  ']) expect(fillEmailText('invoice', { subject: 's', body: '{contactpersoon}' }, { ...EXAMPLE_VALUES, contactPerson }).body).toBe('Voorbeeld BV');
  });
  it('keeps a value as plain text, on one line in the subject', () => {
    const v = { ...EXAMPLE_VALUES, customerName: 'A {iban}\r\nBcc: x@example.com' };
    const r = fillEmailText('invoice', { subject: 'Voor {klant}', body: '{klant}' }, v);
    expect(r).toEqual({ subject: 'Voor A {iban} Bcc: x@example.com', body: 'A {iban}\nBcc: x@example.com', open: [] });
  });
  it('says which placeholder has no value', () => {
    expect(fillEmailText('invoice', { subject: '{iban}', body: '{iban} {klant}' }, { ...EXAMPLE_VALUES, iban: null })).toEqual({ subject: '{iban}', body: '{iban} Voorbeeld BV', open: ['iban'] });
  });
  it('refuses an unknown placeholder and one that does not fit the kind', () => {
    expect(emailTemplateErrors('invoice', { subject: '{factuurnumer}', body: 'x {dagen_te_laat}' })).toEqual(['Onbekend invulveld: {factuurnumer}.', 'Dit invulveld past niet bij deze e-mail: {dagen_te_laat}.']);
    expect(emailTemplateErrors('payment_confirmation', { subject: 'x', body: '{openstaand} {iban}' })).toEqual(['Dit invulveld past niet bij deze e-mail: {openstaand}, {iban}.']);
    expect(emailTemplateErrors('credit_note', { subject: 'x', body: '{vervaldatum}' })).toHaveLength(1);
    expect(emailTemplateErrors('reminder_final', { subject: 'x', body: placeholdersFor('reminder_final').map((p) => `{${p.name}}`).join(' ') })).toEqual([]);
  });
  it('limits a subject to one line and both to a length', () => {
    expect(emailTextErrors({ subject: 'a\nBcc: b', body: 'x' })).toEqual(['Het onderwerp mag maar één regel zijn.']);
    expect(emailTextErrors({ subject: 'a\u2028b', body: 'x' })).toHaveLength(1);
    expect(emailTextErrors({ subject: ' ', body: ' \n' })).toEqual(['Vul een onderwerp in.', 'Vul een tekst in.']);
    expect(emailTextErrors({ subject: 'a'.repeat(MAX_SUBJECT + 1), body: 'b'.repeat(MAX_BODY + 1) })).toHaveLength(2);
    expect(emailTextErrors({ subject: 'a'.repeat(MAX_SUBJECT), body: 'b'.repeat(MAX_BODY) })).toEqual([]);
  });
  it('normalises line ends and drops control characters', () => {
    expect(normalizeEmailText({ subject: ' a ', body: 'a\r\nb\rc\u0000\u0007\td\n\n' })).toEqual({ subject: 'a', body: 'a\nb\nc\td' });
    expect(oneLine(' Jan\r\nBcc:\tx\u0000y ')).toBe('Jan Bcc: x y');
  });
});

describe('isEmailAddress', () => {
  it.each(['a@example.com', 'jan.jansen+factuur@mail.example.com', "o'brien@example.nl", 'x_1@xn--bcher-kva.example'])('accepts %s', (s) => expect(isEmailAddress(s)).toBe(true));
  it.each([
    '', 'a', 'a@b', '-oQ/tmp@example.com', 'a@example.com,b@example.com', 'a@example.com b@example.com', 'a@example.com\nBcc: b@example.com', 'a@example.com\n', 'Jan <a@example.com>',
    '"a b"@example.com', 'a@-example.com', 'a@example.com-', 'a..b@example.com', '.a@example.com', 'a.@example.com', 'a@[127.0.0.1]', 'a@127.0.0.1', 'a%b@example.com', 'é@example.com', `${'a'.repeat(65)}@example.com`,
  ])('refuses %j', (s) => expect(isEmailAddress(s)).toBe(false));
});

describe('settledByPayment', () => {
  const bank = { accountType: 'asset', systemRole: null } as const;
  const invoice: DebtorsBooking = { entryNo: 1, sourceType: 'sales_invoice', debtorsCents: 12100, reversed: false, otherLines: [{ accountType: 'revenue', systemRole: null, amountCents: -10000 }] };
  const paid = (o: Partial<DebtorsBooking> = {}): DebtorsBooking => ({ entryNo: 2, sourceType: 'bank_transaction', debtorsCents: -12100, reversed: false, otherLines: [{ ...bank, amountCents: 12100 }], ...o });

  it('is true for a payment through the bank and for cash or private in a manual entry', () => {
    expect(settledByPayment(0, [invoice, paid()])).toBe(true);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'manual' })])).toBe(true);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'manual', otherLines: [{ accountType: 'equity', systemRole: 'private_withdrawals', amountCents: 12100 }] })])).toBe(true);
  });
  it('is true when a small difference was written off with the payment', () => {
    expect(settledByPayment(0, [invoice, paid({ otherLines: [{ ...bank, amountCents: 12000 }, { accountType: 'expense', systemRole: 'payment_differences', amountCents: 100 }] })])).toBe(true);
  });
  it('is false while something is open', () => {
    expect(settledByPayment(100, [invoice, paid({ debtorsCents: -12000 })])).toBe(false);
    expect(settledByPayment(-100, [invoice, paid({ debtorsCents: -12200 })])).toBe(false);
  });
  it('is false after a credit note, a write-off or settling with another document', () => {
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'sales_invoice', otherLines: [{ accountType: 'revenue', systemRole: null, amountCents: 10000 }] })])).toBe(false);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'manual', otherLines: [{ accountType: 'expense', systemRole: null, amountCents: 12100 }] })])).toBe(false);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'manual', otherLines: [{ accountType: 'liability', systemRole: 'creditors', amountCents: 12100 }] })])).toBe(false);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'manual', otherLines: [{ accountType: 'asset', systemRole: 'suspense', amountCents: 12100 }] })])).toBe(false);
  });
  it('looks at the last booking that lowered the open amount', () => {
    const part = paid({ debtorsCents: -6000, otherLines: [{ ...bank, amountCents: 6000 }] });
    const writeOff: DebtorsBooking = { entryNo: 3, sourceType: 'manual', debtorsCents: -6100, reversed: false, otherLines: [{ accountType: 'expense', systemRole: null, amountCents: 6100 }] };
    expect(settledByPayment(0, [writeOff, invoice, part])).toBe(false);
    expect(settledByPayment(0, [invoice, { ...writeOff, entryNo: 2 }, { ...part, entryNo: 3 }])).toBe(true);
  });
  it('ignores a reversed payment, an opening balance and an imported history', () => {
    expect(settledByPayment(0, [invoice, paid({ reversed: true })])).toBe(false);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'ledger_import' })])).toBe(false);
    expect(settledByPayment(0, [invoice, paid({ sourceType: 'opening_balance' })])).toBe(false);
    expect(settledByPayment(0, [])).toBe(false);
  });
});

describe('emailRefusal', () => {
  const s: EmailSubject = { documentKind: 'invoice', final: true, isImported: false, openCents: 100, daysOverdue: 1, settledByPayment: false };
  it('sends a final document as what it is', () => {
    expect(emailRefusal('invoice', s)).toBeNull();
    expect(emailRefusal('credit_note', { ...s, documentKind: 'credit_note' })).toBeNull();
    expect(emailRefusal('invoice', { ...s, final: false })).toMatch(/definitief/);
    expect(emailRefusal('credit_note', s)).toMatch(/past niet/);
    expect(emailRefusal('invoice', { ...s, documentKind: 'credit_note' })).toMatch(/past niet/);
    expect(emailRefusal('invoice', { ...s, isImported: true })).toMatch(/geen pdf/);
  });
  it('reminds only of an overdue invoice with an open amount', () => {
    expect(emailRefusal('reminder_first', s)).toBeNull();
    expect(emailRefusal('reminder_final', { ...s, isImported: true })).toBeNull();
    expect(emailRefusal('reminder_first', { ...s, daysOverdue: 0 })).toMatch(/vervaldatum/);
    expect(emailRefusal('reminder_first', { ...s, openCents: 0 })).toMatch(/niets meer open/);
    expect(emailRefusal('reminder_first', { ...s, openCents: -100 })).toMatch(/niets meer open/);
    expect(emailRefusal('reminder_first', { ...s, documentKind: 'credit_note' })).toMatch(/creditfactuur/);
    expect(emailRefusal('reminder_first', { ...s, final: false })).toMatch(/definitief/);
  });
  it('confirms only a payment', () => {
    expect(emailRefusal('payment_confirmation', { ...s, openCents: 0, settledByPayment: true })).toBeNull();
    expect(emailRefusal('payment_confirmation', { ...s, openCents: 0 })).toMatch(/niet met een betaling/);
    expect(emailRefusal('payment_confirmation', { ...s, documentKind: 'credit_note', settledByPayment: true })).toMatch(/creditfactuur/);
  });
});

describe('nextReminder', () => {
  it('suggests the next one, and stays at the last', () => {
    expect(nextReminder([])).toBe('reminder_first');
    expect(nextReminder(['invoice'])).toBe('reminder_first');
    expect(nextReminder(['reminder_first', 'invoice'])).toBe('reminder_second');
    expect(nextReminder(['reminder_second', 'reminder_first'])).toBe('reminder_final');
    expect(nextReminder(['reminder_final'])).toBe('reminder_final');
  });
});

describe('shownStatus', () => {
  it('shows a message that was never finished as unknown', () => {
    const start = new Date('2026-03-01T10:00:00Z');
    expect(shownStatus('sending', start, new Date(start.getTime() + SENDING_TIMEOUT_MS))).toBe('sending');
    expect(shownStatus('sending', start, new Date(start.getTime() + SENDING_TIMEOUT_MS + 1))).toBe('unknown');
    expect(shownStatus('sent', start, new Date('2027-01-01'))).toBe('sent');
    expect(shownStatus('failed', start, new Date('2027-01-01'))).toBe('failed');
  });
});
