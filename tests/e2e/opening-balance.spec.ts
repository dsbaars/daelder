import { type Page, expect, test } from '@playwright/test';
import { createZip } from '../../src/lib/zip';
import { ingCsv } from '../helpers/bank';
import { OWN, type UblSpec, ubl, ublBytes, ublCredit384 } from '../helpers/ubl';
import { addVirtualAuthenticator, createUserWithAdministration, registerAndSignIn } from './helpers';

// Issue #36: switch without an auditfile. The whole way through the screens, with invented UBL files: balance, sales
// files with a paid one, a credit note and a wrong one, a purchase from a zip and one typed, the check, and then a
// payment and a credit note for an old invoice.

const YEAR = new Date().getFullYear();
const OLD = YEAR - 1;
const file = (spec: UblSpec) => ({ name: `${spec.number}.xml`, mimeType: 'text/xml', buffer: Buffer.from(ubl(spec)) });
const eur = (page: Page, label: string, amount: string) => page.getByLabel(label).fill(amount);

const SALES: UblSpec[] = [
  { number: `F${OLD}-0039`, date: `${OLD}-10-01`, vat: [['S', '21.00', 70000, 14700]] },
  { number: `F${OLD}-0040`, date: `${OLD}-12-02`, dueDate: `${YEAR}-01-01`, vat: [['S', '21.00', 100000, 21000]] },
  { number: `F${OLD}-0041`, date: `${OLD}-12-10`, dueDate: `${YEAR}-01-09`, vat: [['S', '21.00', 50000, 10500], ['S', '9.00', 20000, 1801]] },
  { number: `F${OLD}-0042`, date: `${OLD}-12-20`, dueDate: `${YEAR}-01-19`, vat: [['E', '0.00', 50000, 0]], buyer: { name: 'Blue Lake Inc.', kvk: null, vatId: null, country: 'US' } },
];
const SUPPLIER = { name: 'Drukkerij Letter', kvk: '55555555', vatId: 'NL555555555B01' };

test('start with an opening balance and open invoices from UBL', async ({ page }) => {
  test.setTimeout(180_000);
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);
  await page.goto('/instellingen');
  await page.getByLabel('Adres', { exact: true }).fill('Dorpsstraat 1');
  await page.getByLabel('Postcode', { exact: true }).fill('1234 AB');
  await page.getByLabel('Plaats', { exact: true }).fill('Utrecht');
  await page.getByLabel('KVK-nummer').fill(OWN.kvk!);
  await page.getByLabel('Btw-id').fill(OWN.vatId!);
  await page.getByRole('button', { name: 'Bedrijfsgegevens opslaan' }).click();
  await expect(page.getByTestId('form-success').first()).toHaveText('Bedrijfsgegevens opgeslagen.');

  await page.getByRole('link', { name: 'Boekhouding importeren' }).or(page.getByRole('button', { name: 'Boekhouding importeren' })).click();
  await page.getByRole('button', { name: 'Beginnen met een beginbalans' }).click();
  await expect(page.getByRole('heading', { name: 'Beginnen met een beginbalans' })).toBeVisible({ timeout: 20_000 });

  // Step 1: a wrong amount and a difference are shown at once, and nothing typed is lost by a reload.
  await page.getByLabel('Beginnen op').selectOption(String(YEAR));
  await eur(page, 'Debet 1000 Bank', '8.450,25');
  await eur(page, 'Debet 1100 Debiteuren', '2.662,00');
  await eur(page, 'Credit 1550 Btw-afdracht', '1.234,00');
  await eur(page, 'Credit 1600 Crediteuren', '847,00');
  await eur(page, 'Credit 0500 Eigen vermogen', '9.031,2x');
  await expect(page.getByLabel('Credit 0500 Eigen vermogen')).toHaveAttribute('aria-invalid', 'true');
  await eur(page, 'Credit 0500 Eigen vermogen', '9.031,20');
  await expect(page.getByTestId('opening-difference')).toHaveText('EUR 0,05');
  await page.reload();
  await expect(page.getByLabel('Debet 1000 Bank')).toHaveValue('8.450,25', { timeout: 20_000 });
  await expect(page.getByLabel('Debet 1400 Te vorderen btw')).toHaveCount(0);
  await page.getByRole('button', { name: 'Verder' }).click();

  // Step 2: the good files, a credit note, one of another company, and one that is broken.
  await page.getByLabel(/UBL-bestanden/).setInputFiles([
    ...SALES.map(file),
    file({ ...ublCredit384(`C${OLD}-0002`, 10000, 2100, `credit op F${OLD}-0041`), date: `${OLD}-12-15` }),
    file({ number: 'VREEMD-1', date: `${OLD}-12-01`, seller: SUPPLIER }),
    { name: 'kapot.xml', mimeType: 'text/xml', buffer: Buffer.from('<Invoice') },
  ]);
  const invoices = page.getByTestId('opening-invoice');
  await expect(invoices).toHaveCount(4, { timeout: 30_000 });
  await expect(page.getByTestId('notes-error')).toContainText('VREEMD-1.xml');
  await expect(page.getByTestId('notes-error')).toContainText('kapot.xml');
  await expect(page.getByTestId('notes-credit')).toContainText(`C${OLD}-0002 van EUR 121,00 wordt niet overgenomen`);
  await page.getByLabel(`F${OLD}-0039 overnemen`).uncheck();
  await eur(page, `Openstaand bedrag factuur F${OLD}-0041`, '702,00');
  await expect(page.getByLabel(`Btw-code factuur F${OLD}-0041 9%`).locator('option:checked')).toHaveText(/^V9 - /);
  await expect(page.getByTestId('sales-rest')).toHaveText('EUR 250,00');
  await page.getByRole('button', { name: 'Verder' }).click();

  // Step 3: one from a zip, one typed.
  await page.getByLabel(/UBL-bestanden/).setInputFiles({ name: 'inkoop.zip', mimeType: 'application/zip', buffer: Buffer.from(createZip([{ name: 'L-77.xml', data: ublBytes({ number: 'L-77', date: `${OLD}-12-18`, dueDate: `${YEAR}-01-17`, seller: SUPPLIER, buyer: OWN, vat: [['S', '21', 30000, 6300]] }) }])) });
  await expect(invoices).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Factuur zelf invullen' }).click();
  await page.getByLabel('Leverancier 1').fill('Pand en Co');
  await page.getByLabel('Factuurnummer 1').fill('HUUR-12');
  await page.getByLabel('Factuurdatum 1').fill(`${OLD}-12-01`);
  await eur(page, 'Totaal incl. btw (EUR) 1', '484');
  await eur(page, 'Waarvan btw (EUR) 1', '84');
  await expect(page.getByTestId('purchases-rest')).toHaveText('EUR 0,00');
  await page.getByRole('button', { name: 'Verder' }).click();

  // Step 4: what is still wrong, each with the way back, and what was typed is still there.
  const problems = page.getByTestId('opening-problems');
  await expect(problems).toContainText('niet in evenwicht', { timeout: 30_000 });
  await expect(problems).toContainText(`F${OLD}-0042: Kies de btw-code voor EUR 500,00 tegen 0%`);
  await expect(page.getByTestId('opening-confirm')).toBeDisabled();
  await page.getByRole('button', { name: 'Naar stap 2: Verkoopfacturen' }).click();
  await expect(page.getByTestId('invoice-problems')).toContainText('Kies de btw-code');
  const code = page.getByLabel(`Btw-code factuur F${OLD}-0042 0%`);
  await code.selectOption({ label: (await code.locator('option').filter({ hasText: /^VGEEN/ }).textContent())! });
  await page.getByRole('button', { name: /^1\. Beginbalans/ }).click();
  await eur(page, 'Credit 0500 Eigen vermogen', '9.031,25');
  await expect(page.getByTestId('opening-difference')).toHaveText('EUR 0,00');
  await page.getByRole('button', { name: /^4\. Controleren/ }).click();

  await expect(page.getByTestId('opening-documents').getByRole('row')).toHaveCount(6, { timeout: 30_000 });
  await expect(problems).toHaveCount(0);
  await expect(page.getByTestId('check-debtors')).toContainText('250,00');
  await expect(page.getByTestId('opening-warnings')).toContainText('ongeveer EUR 314,92 btw');
  await expect(page.getByTestId('opening-confirm')).toBeDisabled();
  await page.getByLabel(/EUR 250,00 debet op Debiteuren heeft geen factuur/).check();
  await page.getByTestId('opening-confirm').click();
  await page.getByRole('button', { name: 'Ja, boeken' }).click();
  await expect(page.getByTestId('opening-result')).toContainText('3 openstaande verkoopfacturen en 2 openstaande inkoopfacturen', { timeout: 30_000 });
  await expect(page.getByTestId('numbering-suggestion')).toContainText(`nummer F${YEAR}-0001`);

  // A second start is not possible, and the start is in the list of imports.
  await page.goto('/instellingen/import/beginbalans');
  await expect(page.getByTestId('opening-blocker')).toContainText(`al begonnen met een beginbalans op 1 januari ${YEAR}`, { timeout: 20_000 });
  await page.goto('/instellingen/import');
  await expect(page.getByTestId('previous-imports')).toContainText(`Beginbalans per 1 januari ${YEAR}`);
  await page.goto(`/rapporten/balans?datum=${YEAR}-01-01`);
  await expect(page.getByTestId('balance-status')).toHaveText('De balans is in evenwicht.');

  // The payment of an old invoice.
  await page.goto('/bank');
  const csv = ingCsv('NL61TEST0009999999', [{ date: `${YEAR}-01-10`, amountCents: 121000, name: 'Klant Zonnebloem B.V.', iban: 'NL91TEST0000000099', description: `F${OLD}-0040` }], 966025);
  await page.getByTestId('import-input').setInputFiles({ name: 'ing.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByTestId('count-new')).toHaveText('1', { timeout: 20_000 });
  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  await expect(page.getByTestId('suggestion').first()).toContainText(`F${OLD}-0040`, { timeout: 20_000 });
  await page.keyboard.press('1');
  await expect(page.getByTestId('suggestion').first()).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  // The old invoice: its original file, and a credit note.
  await page.goto('/verkoop');
  await expect(page.getByTestId('invoice-list').getByRole('row').filter({ hasText: `F${OLD}-0040` })).toContainText('Betaald');
  await page.getByRole('link', { name: `F${OLD}-0041` }).click();
  await expect(page.getByTestId('open-amount')).toHaveText(/702,00/, { timeout: 20_000 });
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Originele factuur (UBL) downloaden' }).click();
  expect((await download).suggestedFilename()).toBe(`F${OLD}-0041.xml`);
  await page.getByRole('button', { name: 'Creditfactuur maken' }).click();
  await expect(page.getByRole('button', { name: 'Regel toevoegen' })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  await page.getByLabel('Omschrijving regel 1').fill('Correctie');
  await page.getByLabel('Aantal regel 1').fill('1');
  // All of the 200 at 9%: the VAT of the file (18,01) and not our own calculation (18,00).
  await page.getByLabel('Prijs regel 1').fill('200,00');
  await page.getByLabel('Btw-code regel 1').selectOption({ label: 'V9 - Verkoop 9%' });
  await expect(page.getByTestId('total-vat')).toHaveText(/18,01/);
  await page.getByLabel('Btw-code regel 1').selectOption({ label: 'V21 - Verkoop 21%' });
  // More than the 702 that was open at the start.
  await expect(page.getByTestId('past-opening')).toHaveCount(0);
  await page.getByLabel('Prijs regel 1').fill('600,00');
  await expect(page.getByTestId('past-opening')).toContainText('nog EUR 702,00 open. Je crediteert EUR 705,00.');
  await page.getByLabel('Prijs regel 1').fill('100,00');
  await expect(page.getByTestId('past-opening')).toHaveCount(0);
  await page.getByLabel('Omzetrekening regel 1').selectOption({ label: '8000 - Omzet' });
  await page.getByRole('button', { name: 'Opslaan', exact: true }).click();
  await expect(page.getByTestId('form-success')).toHaveText('Concept opgeslagen.');

  // The old purchase: its file, and no reversal.
  await page.goto('/inkoop');
  await page.getByRole('row').filter({ hasText: 'Drukkerij Letter' }).getByRole('link').first().click();
  await expect(page.getByTestId('document-preview')).toContainText('L-77.xml', { timeout: 20_000 });
  await expect(page.getByTestId('purchase-status').getByTestId('imported-badge')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tegenboeken' })).toHaveCount(0);
});
