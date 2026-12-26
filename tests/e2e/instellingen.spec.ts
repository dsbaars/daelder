import { type Page, expect, test } from '@playwright/test';
import { expectNoSidewaysScroll, invite, invitedPerson, joinWithNewPasskey, newOwner, newPerson } from './access';

// The settings in sections: the menu, the pages behind it, and the addresses from before.

const section = (page: Page, name: string) => page.getByRole('navigation', { name: 'Instellingen' }).getByRole('link', { name, exact: true });

test('the owner finds every setting in its section and the old addresses keep working', async ({ page }) => {
  test.slow();
  await newOwner(page);
  await page.goto('/instellingen');
  await expect(section(page, 'Bedrijf')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByLabel('Naam', { exact: true })).toBeVisible();

  await section(page, 'Facturen').click();
  await expect(page.getByLabel('Logobestand')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByLabel('Nummerformaat')).toBeVisible();
  await page.getByLabel('Betaaltermijn (dagen)').fill('400');
  await page.getByRole('button', { name: 'Betaaltermijn en voettekst opslaan' }).click();
  await expect(page.getByTestId('form-error')).toContainText('tussen 0 en 365');
  await page.getByLabel('Betaaltermijn (dagen)').fill('30');
  await page.getByLabel('Factuurvoettekst').fill('Bedankt voor je opdracht.');
  await page.getByRole('button', { name: 'Betaaltermijn en voettekst opslaan' }).click();
  await expect(page.getByTestId('form-success')).toHaveText('Betaaltermijn en voettekst opgeslagen.');

  // Saving the company details leaves them alone.
  await section(page, 'Bedrijf').click();
  await page.getByLabel('Plaats', { exact: true }).fill('Utrecht');
  await page.getByRole('button', { name: 'Bedrijfsgegevens opslaan' }).click();
  await expect(page.getByTestId('form-success')).toHaveText('Bedrijfsgegevens opgeslagen.');
  await page.goto('/instellingen/facturen');
  await expect(page.getByLabel('Betaaltermijn (dagen)')).toHaveValue('30');
  await expect(page.getByLabel('Factuurvoettekst')).toHaveValue('Bedankt voor je opdracht.');

  for (const [path, heading, inSection] of [
    ['/instellingen/grootboekschema', 'Grootboekschema', 'Boekhouding'],
    ['/instellingen/import', 'Boekhouding importeren (XAF)', 'Boekhouding'],
    ['/instellingen/personen', 'Mensen met toegang', 'Toegang'],
    ['/instellingen/activiteit', 'Wie deed wat', 'Toegang'],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
    await expect(section(page, inSection)).toHaveAttribute('aria-current', 'true');
  }

  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['', '/facturen', '/email', '/boekhouding', '/toegang', '/backups']) {
    await page.goto(`/instellingen${path}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectNoSidewaysScroll(page);
  }
});

test('who may only read sees the settings, and no form', async ({ page, browser }) => {
  test.slow();
  const { administration } = await newOwner(page);
  const person = await invite(page, invitedPerson('Vera Lezer'), 'Alleen lezen');
  const viewer = await newPerson(browser);
  await joinWithNewPasskey(viewer, person.path, administration);
  await viewer.goto('/instellingen');
  await expect(viewer.getByTestId('company-facts')).toContainText(administration);
  await section(viewer, 'Facturen').click();
  await expect(viewer.getByTestId('invoice-facts')).toContainText('14 dagen');
  await section(viewer, 'Boekhouding').click();
  await expect(viewer.getByRole('link', { name: 'Grootboekschema' })).toBeVisible();
  await expect(viewer.getByRole('link', { name: 'Boekhouding importeren' })).toHaveCount(0);
  await section(viewer, 'Toegang').click();
  await expect(viewer.getByRole('link', { name: 'Wie deed wat' })).toBeVisible();
  await expect(viewer.getByRole('link', { name: 'Mensen met toegang' })).toHaveCount(0);
  // An address somebody kept still answers, as before.
  await viewer.goto('/instellingen/import');
  await expect(viewer.getByTestId('role-notice')).toBeVisible();
  await expect(viewer.getByRole('button', { name: /opslaan|uploaden/i })).toHaveCount(0);
  await viewer.context().close();
});
