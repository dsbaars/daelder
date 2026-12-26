import { type Page, expect, test } from '@playwright/test';
import { E2E_MAIL_PORT } from '../../playwright.config';
import { today } from '../../src/core/today';
import { ingCsv } from '../helpers/bank';
import { type SmtpServer, readMail, startSmtpServer } from '../helpers/smtp-server';
import { expectNoSidewaysScroll, invite, invitedPerson, joinWithNewPasskey, newOwner, newPerson } from './access';
import { bookInvoice, prepareInvoicing } from './bookkeeping';
import { ownerQuery } from './helpers';

// Emailing an invoice, a reminder and a payment confirmation, against a mail server that this file starts itself.
// One at a time: the tests share that server.
test.describe.configure({ mode: 'serial' });

let mail: SmtpServer;
test.beforeAll(async () => {
  mail = await startSmtpServer({ port: E2E_MAIL_PORT });
});
test.afterAll(() => mail.close());
test.beforeEach(() => {
  test.slow();
  mail.received.length = 0;
  mail.options.refuse = undefined;
  mail.options.drop = undefined;
});

const TO = 'administratie@klant.example.com';
const dayString = (daysAgo: number) => new Date(Date.parse(today()) - daysAgo * 86_400_000).toISOString().slice(0, 10);

/** An owner with one final invoice of EUR 242,00 to a customer with an email address. */
async function ownerWithInvoice(page: Page, daysAgo: number) {
  const { administration } = await newOwner(page);
  await prepareInvoicing(page);
  await ownerQuery('update contacts set email = $1 where administration_id = (select id from administrations where name = $2)', [TO, administration]);
  await ownerQuery("update administrations set iban = 'NL91ABNA0417164300' where name = $1", [administration]);
  const id = await bookInvoice(page, dayString(daysAgo));
  return { administration, id, number: (await page.getByTestId('invoice-number').textContent())! };
}

test('an invoice goes out after a check, with its pdf, and stands in the history', async ({ page }) => {
  const { id, number } = await ownerWithInvoice(page, 1);
  // Finalizing sends nothing.
  expect(mail.received).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Herinnering mailen' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Betaalbevestiging mailen' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Factuur mailen' }).click();
  await expect(page.getByLabel('Aan', { exact: true })).toHaveValue(TO, { timeout: 20_000 });
  await expect(page.getByLabel('Onderwerp')).toHaveValue(new RegExp(number));
  await expect(page.getByTestId('email-attachment')).toContainText('.pdf');
  expect(mail.received).toHaveLength(0);

  // The server refuses it: the text stays, and the same text can go again.
  await page.getByLabel('Tekst').fill('Beste klant,\n\nHierbij de factuur.');
  mail.options.refuse = 'RCPT';
  await page.getByRole('button', { name: 'Versturen' }).click();
  await expect(page.getByTestId('form-error')).toContainText('niet verstuurd', { timeout: 20_000 });
  await expect(page.getByLabel('Tekst')).toHaveValue('Beste klant,\n\nHierbij de factuur.');
  mail.options.refuse = undefined;
  await page.getByRole('button', { name: 'Versturen' }).click();
  await expect(page).toHaveURL(new RegExp(`/verkoop/${id}$`), { timeout: 20_000 });

  expect(mail.received).toHaveLength(1);
  expect(mail.received[0]!.to).toEqual([TO]);
  const sent = readMail(mail.received[0]!.raw);
  expect(sent.text).toContain('Hierbij de factuur.');
  const pdf = await (await page.request.get(`/verkoop/${id}/pdf`)).body();
  expect(sent.attachments).toHaveLength(1);
  expect(sent.attachments[0]!.bytes.equals(pdf)).toBe(true);

  const history = page.getByTestId('email-history-item');
  await expect(history).toHaveCount(2);
  await expect(history.first()).toContainText('Verstuurd');
  await expect(history.last()).toContainText('Mislukt');
  await history.first().getByText('Bekijk de tekst').click();
  await expect(history.first().getByText('Hierbij de factuur.')).toBeVisible();
});

test('two tabs send one email, and a broken connection is reported as unknown', async ({ page }) => {
  const { id } = await ownerWithInvoice(page, 1);
  const other = await page.context().newPage();
  for (const p of [page, other]) {
    await p.goto(`/verkoop/${id}/email?soort=factuur`);
    await expect(p.getByLabel('Aan', { exact: true })).toHaveValue(TO, { timeout: 20_000 });
  }
  await Promise.all([page.getByRole('button', { name: 'Versturen' }).click(), other.getByRole('button', { name: 'Versturen' }).click()]);
  await expect
    .poll(async () => (await page.getByTestId('form-error').count()) + (await other.getByTestId('form-error').count()), { timeout: 20_000 })
    .toBe(1);
  expect(mail.received).toHaveLength(1);
  await other.close();

  mail.options.drop = 'message';
  await page.goto(`/verkoop/${id}/email?soort=factuur`);
  await expect(page.getByTestId('email-warnings')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Versturen' }).click();
  await expect(page.getByTestId('email-unknown')).toContainText('niet bekend', { timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Versturen' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Terug naar de factuur' }).click();
  await expect(page.getByTestId('email-history-item').first()).toContainText('Onbekend', { timeout: 20_000 });
});

test('a reminder from the overview, and a confirmation after the payment is booked', async ({ page }) => {
  const { id, number } = await ownerWithInvoice(page, 30);
  await page.goto('/verkoop');
  await page.getByRole('button', { name: 'Herinneringen' }).click();
  await expect(page.getByTestId('last-transaction')).toContainText('nog geen banktransacties', { timeout: 20_000 });
  const row = page.getByTestId('overdue-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('16 dagen te laat');
  await expect(row).toContainText('242,00');
  await row.getByRole('button', { name: /Eerste herinnering/ }).click();
  await expect(page.getByLabel('Soort herinnering')).toHaveValue('reminder_first', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Versturen' }).click();
  await expect(page.getByTestId('email-history-item')).toContainText('Eerste herinnering', { timeout: 20_000 });
  const reminder = readMail(mail.received[0]!.raw);
  expect(reminder.text).toContain('242,00');
  expect(reminder.attachments).toHaveLength(1);

  await page.goto('/verkoop/herinneringen');
  await expect(page.getByTestId('overdue-row').getByRole('button', { name: /Tweede herinnering/ })).toBeVisible();

  const csv = ingCsv('NL61TEST0009999999', [{ date: dayString(2), amountCents: 24200, name: 'Klant BV', iban: 'NL91TEST0000000099', description: `Betaling factuur ${number}` }]);
  await page.goto('/bank');
  await page.getByTestId('import-input').setInputFiles({ name: 'ing.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByTestId('import-result')).toBeVisible({ timeout: 20_000 });
  await page.goto('/verkoop/herinneringen');
  await expect(page.getByTestId('last-transaction')).toContainText('1 banktransactie nog niet verwerkt');

  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('suggestion').first()).toContainText(number, { timeout: 20_000 });
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Betaalbevestiging mailen' }).click({ timeout: 20_000 });
  await expect(page).toHaveURL(new RegExp(`/verkoop/${id}/email\\?soort=betaalbevestiging$`), { timeout: 20_000 });
  await expect(page.getByTestId('email-attachment')).toHaveText('Geen');
  await page.getByRole('button', { name: 'Versturen' }).click();
  await expect(page.getByTestId('email-history-item')).toHaveCount(2, { timeout: 20_000 });
  expect(mail.received).toHaveLength(2);
  expect(readMail(mail.received[1]!.raw).attachments).toHaveLength(0);
  await expect(page.getByRole('button', { name: 'Herinnering mailen' })).toHaveCount(0);
  await page.goto('/verkoop/herinneringen');
  await expect(page.getByTestId('overdue-row')).toHaveCount(0);
});

test('the owner sends a test email and writes an own text; who may only read cannot', async ({ page, browser }) => {
  const { administration } = await newOwner(page);
  await page.goto('/instellingen/email');
  await expect(page.getByTestId('email-status')).toContainText('post@example.com');
  await page.getByRole('button', { name: 'Testmail versturen' }).click();
  await expect(page.getByTestId('form-success')).toContainText('aangenomen', { timeout: 20_000 });
  expect(mail.received).toHaveLength(1);
  expect(mail.received[0]!.to[0]).toMatch(/^e2e-.*@example\.test$/);

  await page.getByRole('link', { name: /Eerste herinnering/ }).click();
  await page.getByLabel('Tekst').fill('Graag nog {openstaand} voor {onzin}.');
  await expect(page.getByTestId('form-error')).toContainText('{onzin}', { timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Opslaan' })).toBeDisabled();
  await page.getByLabel('Tekst').fill('Graag nog ');
  await page.getByRole('button', { name: '{openstaand}' }).click();
  await expect(page.getByLabel('Tekst')).toHaveValue('Graag nog {openstaand}');
  await expect(page.getByTestId('email-example')).toContainText('Graag nog EUR 1.210,00');
  await page.getByRole('button', { name: 'Opslaan' }).click();
  await expect(page.getByTestId('form-success')).toHaveText('Tekst opgeslagen.');
  await page.reload();
  await expect(page.getByLabel('Tekst')).toHaveValue('Graag nog {openstaand}');

  const person = await invite(page, invitedPerson('Vera Lezer'), 'Alleen lezen');
  const viewer = await newPerson(browser);
  await joinWithNewPasskey(viewer, person.path, administration);
  await viewer.goto('/instellingen/email');
  await expect(viewer.getByRole('button', { name: 'Testmail versturen' })).toHaveCount(0);
  await viewer.goto('/instellingen/email/eerste-herinnering');
  await expect(viewer.getByLabel('Tekst')).toBeDisabled();
  await expect(viewer.getByRole('button', { name: 'Opslaan' })).toHaveCount(0);
  await viewer.context().close();

  await page.goto('/instellingen/email/eerste-herinnering');
  await page.getByRole('button', { name: 'Standaardtekst terugzetten' }).click();
  await expect(page.getByTestId('form-success')).toHaveText('De standaardtekst staat terug.');
  await expect(page.getByLabel('Tekst')).toHaveValue(/^Beste \{contactpersoon\}/);
  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoSidewaysScroll(page);
});
