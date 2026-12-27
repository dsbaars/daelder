import { type Page, expect, test } from '@playwright/test';
import { expectNoSidewaysScroll, invite, invitedPerson, joinWithNewPasskey, newOwner, newPerson } from './access';

// An account at a payment provider (issue #42), against the fixed BTCPay Server of PAYMENT_PROVIDER_MOCK: a key of
// only x's is unknown there, and it has one settled payment of EUR 121,00. Invented keys and addresses.

const SERVER = 'https://btcpay.example.test';
const STORE = 'E2eStore1';
const WRONG_KEY = 'x'.repeat(32);
const KEY = 'e2e-invented-api-key-0123456789';
const NEW_KEY = 'e2e-invented-api-key-9876543210';

async function expectNoKeyInPage(page: Page) {
  const html = await page.content();
  for (const key of [WRONG_KEY, KEY, NEW_KEY]) expect(html).not.toContain(key);
}

async function openConnectForm(page: Page) {
  await page.goto('/bank');
  await page.getByRole('button', { name: 'BTCPay Server koppelen' }).click();
  const form = page.getByTestId('connect-provider');
  await expect(form.getByLabel('Naam', { exact: true })).toBeFocused();
  await form.getByLabel('Adres van de server').fill(SERVER);
  await form.getByLabel('Store-ID').fill(STORE);
  return form;
}

async function connect(page: Page) {
  const form = await openConnectForm(page);
  await form.getByLabel('API-sleutel').fill(KEY);
  await form.getByRole('button', { name: 'Koppelen', exact: true }).click();
  await expect(page.getByTestId('provider-account')).toBeVisible({ timeout: 20_000 });
}

async function fetchNow(page: Page, expected: { fresh: number; duplicate: number }) {
  await page.getByRole('button', { name: 'Nu ophalen' }).click();
  await expect(page.getByTestId('fetch-new')).toHaveText(String(expected.fresh), { timeout: 20_000 });
  await expect(page.getByTestId('fetch-duplicate')).toHaveText(String(expected.duplicate));
}

test('connect, fetch, add by hand, disconnect and reconnect', async ({ page }) => {
  await newOwner(page);

  // A key the server does not know: the error, what was typed stays, and nothing is made
  const form = await openConnectForm(page);
  const key = form.getByLabel('API-sleutel');
  await expect(key).toHaveAttribute('type', 'password');
  await expect(key).toHaveAttribute('autocomplete', 'off');
  await key.fill(WRONG_KEY);
  await form.getByRole('button', { name: 'Koppelen', exact: true }).click();
  await expect(form.getByTestId('form-error')).toBeVisible({ timeout: 20_000 });
  await expect(form.getByLabel('Store-ID')).toHaveValue(STORE);
  await expect(key).toHaveValue(WRONG_KEY);
  await expectNoKeyInPage(page);
  await page.reload();
  await expect(page.getByTestId('no-accounts')).toBeVisible();
  await expect(page.getByTestId('bank-account')).toHaveCount(0);

  await connect(page);
  await expect(page.getByTestId('connect-provider')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'BTCPay Server koppelen' })).toBeFocused();
  await expect(page.getByTestId('provider-connection')).toContainText(SERVER);
  await expect(page.getByTestId('provider-connection')).toContainText(STORE);
  await expect(page.getByTestId('provider-last-fetched')).toHaveText('Nog niet opgehaald');
  await expect(page.getByTestId('bank-account-iban')).toHaveCount(0);
  await expectNoKeyInPage(page);

  await fetchNow(page, { fresh: 1, duplicate: 0 });
  await expect(page.getByTestId('provider-last-fetched')).toContainText('Laatst opgehaald:');
  await expect(page.getByTestId('unprocessed-count')).toHaveText('1 onverwerkt');
  await fetchNow(page, { fresh: 0, duplicate: 1 });

  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR 121,00');
  await expectNoKeyInPage(page);

  // By hand, on a phone: money that left, shown as negative
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/bank');
  await page.getByRole('button', { name: 'Transactie toevoegen' }).click();
  const add = page.getByTestId('add-transaction-form');
  await expect(add.getByLabel('Datum')).toBeFocused();
  await expect(add.getByLabel('Datum')).not.toHaveValue('');
  await add.getByRole('radio', { name: 'Af' }).check();
  await add.getByLabel("Bedrag in euro's").fill('1.234');
  await add.getByLabel('Omschrijving').fill('Bitcoin verkocht');
  await add.getByRole('button', { name: 'Toevoegen', exact: true }).click();
  await expect(add.getByTestId('form-error')).toContainText('Vul een geldig bedrag in');
  await expect(add.getByLabel('Omschrijving')).toHaveValue('Bitcoin verkocht');
  await expectNoSidewaysScroll(page);
  await add.getByLabel("Bedrag in euro's").fill('10,50');
  await add.getByRole('button', { name: 'Toevoegen', exact: true }).click();
  await expect(page.getByTestId('form-success')).toContainText('Transactie toegevoegd.');
  await expect(page.getByTestId('unprocessed-count')).toHaveText('2 onverwerkt');
  await expectNoSidewaysScroll(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('tx-row')).toHaveCount(2);
  await expect(page.getByTestId('tx-row').filter({ hasText: 'Bitcoin verkocht' })).toContainText('-10,50');

  // Disconnect: the account and its transactions stay
  await page.goto('/bank');
  page.once('dialog', (d) => {
    expect(d.message()).toContain('De API-sleutel wordt verwijderd');
    void d.accept();
  });
  await page.getByRole('button', { name: 'Ontkoppelen' }).click();
  await expect(page.getByTestId('provider-disconnected')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Nu ophalen' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ontkoppelen' })).toHaveCount(0);
  await expect(page.getByTestId('unprocessed-count')).toHaveText('2 onverwerkt');

  // Reconnect with a new key; escaping the form keeps nothing
  const toggle = page.getByRole('button', { name: 'Opnieuw koppelen' });
  await toggle.click();
  await page.getByTestId('provider-key-form').getByRole('button', { name: 'Annuleren' }).click();
  await expect(toggle).toBeFocused();
  await toggle.click();
  const keyForm = page.getByTestId('provider-key-form');
  await keyForm.getByLabel('Nieuwe API-sleutel').fill(WRONG_KEY);
  await keyForm.getByRole('button', { name: 'Sleutel opslaan' }).click();
  await expect(keyForm.getByTestId('form-error')).toBeVisible({ timeout: 20_000 });
  await keyForm.getByLabel('Nieuwe API-sleutel').fill(NEW_KEY);
  await keyForm.getByRole('button', { name: 'Sleutel opslaan' }).click();
  await expect(page.getByRole('button', { name: 'Nu ophalen' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('provider-key-form')).toHaveCount(0);
  await expect(page.getByTestId('provider-disconnected')).toHaveCount(0);
  await expectNoKeyInPage(page);
  await fetchNow(page, { fresh: 0, duplicate: 1 });

  // An account without IBAN is archived by its name
  page.once('dialog', (d) => {
    expect(d.message()).toContain('Rekening BTCPay Server archiveren?');
    expect(d.message()).not.toContain('null');
    void d.accept();
  });
  await page.getByTestId('bank-account').getByRole('button', { name: 'Archiveren' }).click();
  await expect(page.getByTestId('archived-account')).toContainText('BTCPay Server');
  await expect(page.getByTestId('archived-account')).not.toContainText('null');
});

test('somebody who is not an owner fetches, but does not connect or see the key settings', async ({ page, browser }) => {
  const owner = await newOwner(page);
  await connect(page);
  const person = await invite(page, invitedPerson('Bea'), 'Volledig');
  const other = await newPerson(browser);
  await joinWithNewPasskey(other, person.path, owner.administration);

  await other.goto('/bank');
  await expect(other.getByTestId('provider-account')).toBeVisible();
  await expect(other.getByRole('button', { name: 'BTCPay Server koppelen' })).toHaveCount(0);
  await expect(other.getByTestId('connect-provider')).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'API-sleutel wijzigen' })).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'Ontkoppelen' })).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'Transactie toevoegen' })).toBeVisible();
  await fetchNow(other, { fresh: 1, duplicate: 0 });
  await expectNoKeyInPage(other);
  await other.context().close();
});
