import { type Ctx } from '../../src/services/context';
import { type OpeningBalanceInput, type OpeningInvoiceSide, type UploadedInvoice, confirmOpeningBalance, uploadOpeningInvoices } from '../../src/services/opening-balance';
import { accountId } from './db';
import { type UblSpec, ublBytes } from './ubl';

/** Uploads invented UBL files, each under its own number. */
export async function uploadUbl(ctx: Ctx, side: OpeningInvoiceSide, specs: readonly UblSpec[]): Promise<UploadedInvoice[]> {
  const { files } = await uploadOpeningInvoices(ctx, { side, files: specs.map((s, i) => ({ filename: `${s.number ?? i}.xml`, bytes: ublBytes(s) })) });
  return files;
}

/** The balances of a trial balance, by account code. */
export async function balancesOf(ctx: Ctx, amounts: Record<string, number>): Promise<OpeningBalanceInput['balances']> {
  return Promise.all(Object.entries(amounts).map(async ([code, amountCents]) => ({ ledgerAccountId: await accountId(ctx.administrationId, code), amountCents })));
}

/** An uploaded sales invoice as the screen sends it: the suggested VAT codes, open for the whole amount. */
export function openSale(f: UploadedInvoice, openCents = f.invoice!.payableCents) {
  return { documentId: f.documentId!, openCents, vatCodeIds: f.invoice!.vat.map((v) => v.suggestedVatCodeId) };
}
export const openPurchase = (f: UploadedInvoice, openCents = f.invoice!.payableCents) => ({ documentId: f.documentId!, openCents });

/** A start with only balances. */
export async function startWith(ctx: Ctx, startYear: number, amounts: Record<string, number>, more: Partial<OpeningBalanceInput> = {}) {
  return confirmOpeningBalance(ctx, { startYear, balances: await balancesOf(ctx, amounts), ...more });
}
