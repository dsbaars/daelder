'use server';

import { revalidatePath } from 'next/cache';
import { MoneyError, parseEuro } from '@/core/money';
import { type ActionResult, runAction } from '@/lib/action';
import { requireActionCtx } from '@/lib/session';
import {
  type BankBookingInput,
  type BankImportResult,
  type BankTransaction,
  type BankTransactionSummary,
  type BookingRule,
  MAX_BANK_FILE_BYTES,
  bookBankTransaction,
  confirmRuleProposals,
  createBookingRule,
  deleteBookingRule,
  getBankTransaction,
  importBankFile,
  listBankTransactions,
  reverseBankBooking,
  updateBankAccount,
  updateBookingRule,
} from '@/services/bank';
import { ServiceError } from '@/services/context';
import { type FetchResult, addProviderTransaction, createPaymentConnection, disconnectPaymentConnection, fetchProviderTransactions, updatePaymentConnection } from '@/services/payment-connections';

export interface ImportOutcome {
  filename: string;
  result: BankImportResult | null;
  error: string | null;
}

/** Imports one bank file. A broken file is reported per file, so a batch can go on with the others. */
export async function importFile(formData: FormData): Promise<ImportOutcome> {
  const ctx = await requireActionCtx();
  const file = formData.get('file');
  const filename = file instanceof File ? file.name || 'bankbestand' : 'bankbestand';
  const r = await runAction(async () => {
    if (!(file instanceof File) || file.size === 0) throw new ServiceError('validation', 'Kies een bestand om te importeren.');
    if (file.size > MAX_BANK_FILE_BYTES) throw new ServiceError('validation', 'Het bestand is groter dan 10 MB.');
    return importBankFile(ctx, { filename, bytes: new Uint8Array(await file.arrayBuffer()) });
  });
  if (r.ok) {
    revalidatePath('/bank');
    return { filename, result: r.data, error: null };
  }
  return { filename, result: null, error: r.error };
}

export interface ConfirmAllOutcome {
  booked: number;
  failed: { id: string; message: string }[];
  /** Warnings of the bookings (e.g. VAT without a document), each message with how often it occurred. */
  warnings: { message: string; count: number }[];
}

export async function confirmAllProposals(bankAccountId?: string): Promise<ActionResult<ConfirmAllOutcome>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    const res = await confirmRuleProposals(ctx, { bankAccountId });
    const counts = new Map<string, number>();
    for (const b of res.booked) for (const w of b.warnings) counts.set(w.message, (counts.get(w.message) ?? 0) + 1);
    return { booked: res.booked.length, failed: res.failed, warnings: [...counts].map(([message, count]) => ({ message, count })) };
  });
  if (r.ok) revalidatePath('/bank');
  return r;
}

export async function saveBankAccount(id: string, name: string, importStartDate: string): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await updateBankAccount(ctx, { id, name, importStartDate: importStartDate.trim() === '' ? null : importStartDate });
  });
  if (r.ok) revalidatePath('/bank');
  return r;
}

/** Archives a bank account (or brings it back): an archived account is hidden and imports nothing. */
export async function archiveBankAccount(id: string, archived: boolean): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await updateBankAccount(ctx, { id, archived });
  });
  if (r.ok) revalidatePath('/bank');
  return r;
}

export async function listTransactions(status: 'unprocessed' | 'processed', cursor?: string, search?: string): Promise<ActionResult<{ items: BankTransactionSummary[]; nextCursor: string | null }>> {
  const ctx = await requireActionCtx();
  return runAction(() => listBankTransactions(ctx, { status, cursor, search: search?.trim() || undefined, limit: 100 }));
}

export async function loadTransaction(id: string): Promise<ActionResult<BankTransaction>> {
  const ctx = await requireActionCtx();
  return runAction(() => getBankTransaction(ctx, id));
}

export async function bookTransaction(id: string, booking: BankBookingInput): Promise<ActionResult<BankTransaction>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => bookBankTransaction(ctx, { id, booking }));
  if (r.ok) revalidatePath('/bank');
  // What is still owed to a person, shown on the processing page, changed.
  if (r.ok && booking.type === 'repay_advance') revalidatePath('/bank/verwerken');
  return r;
}

/** Reverses the booking on the date of the transaction (B28). */
export async function reverseTransaction(id: string): Promise<ActionResult<BankTransaction>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => reverseBankBooking(ctx, { id }));
  if (r.ok) revalidatePath('/bank');
  return r;
}

// ===== Rules =====

export interface RuleValues {
  name: string;
  priority: number;
  matchField: BookingRule['matchField'];
  matchOperator: BookingRule['matchOperator'];
  matchValue: string;
  direction: BookingRule['direction'];
  action: BookingRule['action'];
  ledgerAccountId: string | null;
  vatCodeId: string | null;
  partnerId: string | null;
  isActive: boolean;
}

export async function saveRule(id: string | null, values: RuleValues): Promise<ActionResult<BookingRule>> {
  const ctx = await requireActionCtx();
  const { partnerId, ...rest } = values;
  // The partner only goes along with a private rule of a vof or maatschap.
  const data = rest.action === 'private' ? { ...rest, ledgerAccountId: null, vatCodeId: null, ...(partnerId ? { partnerId } : {}) } : rest;
  const r = await runAction(() => (id ? updateBookingRule(ctx, { id, ...data }) : createBookingRule(ctx, data)));
  if (r.ok) revalidatePath('/bank/regels');
  return r;
}

export async function setRuleActive(id: string, isActive: boolean): Promise<ActionResult<BookingRule>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => updateBookingRule(ctx, { id, isActive }));
  if (r.ok) revalidatePath('/bank/regels');
  return r;
}

export async function removeRule(id: string): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await deleteBookingRule(ctx, { id });
  });
  if (r.ok) revalidatePath('/bank/regels');
  return r;
}

// ===== Payment provider =====
// What carries an API key comes in as FormData: in development Next logs the arguments of a server action, and of
// FormData it shows no contents.

const field = (data: FormData, name: string): string => {
  const v = data.get(name);
  return typeof v === 'string' ? v.trim() : '';
};

export async function connectProvider(data: FormData): Promise<ActionResult<{ warnings: { code: string; message: string }[] }>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    const { warnings } = await createPaymentConnection(ctx, {
      name: field(data, 'name') || undefined,
      serverUrl: field(data, 'serverUrl'),
      storeId: field(data, 'storeId'),
      apiKey: field(data, 'apiKey'),
      importStartDate: field(data, 'importStartDate') || undefined,
    });
    return { warnings };
  });
  if (r.ok) revalidatePath('/bank');
  return r;
}

export async function updateProviderKey(data: FormData): Promise<ActionResult<{ warnings: { code: string; message: string }[] }>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    const { warnings } = await updatePaymentConnection(ctx, { bankAccountId: field(data, 'bankAccountId'), serverUrl: field(data, 'serverUrl') || undefined, apiKey: field(data, 'apiKey') });
    return { warnings };
  });
  if (r.ok) revalidatePath('/bank');
  return r;
}

export async function disconnectProvider(bankAccountId: string): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    await disconnectPaymentConnection(ctx, { bankAccountId });
  });
  if (r.ok) revalidatePath('/bank');
  return r;
}

export async function fetchProvider(bankAccountId: string): Promise<ActionResult<FetchResult>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => fetchProviderTransactions(ctx, { bankAccountId }));
  if (r.ok) {
    revalidatePath('/bank');
    revalidatePath('/bank/verwerken');
  }
  return r;
}

/** A transaction by hand. The amount is typed without a sign and becomes integer cents here; "Af" makes it negative. */
export async function addTransaction(data: FormData): Promise<ActionResult<void>> {
  const ctx = await requireActionCtx();
  const r = await runAction(async () => {
    const direction = field(data, 'direction');
    if (direction !== 'in' && direction !== 'out') throw new ServiceError('validation', 'Kies Af of Bij.');
    let cents: number;
    try {
      cents = parseEuro(field(data, 'amount'));
    } catch (e) {
      if (e instanceof MoneyError) throw new ServiceError('validation', 'Vul een geldig bedrag in, bijvoorbeeld 1.234,56.');
      throw e;
    }
    if (cents <= 0) throw new ServiceError('validation', 'Vul een bedrag boven 0 in; met Af of Bij kies je de richting.');
    await addProviderTransaction(ctx, { bankAccountId: field(data, 'bankAccountId'), date: field(data, 'date'), amountCents: direction === 'out' ? -cents : cents, description: field(data, 'description') });
  });
  if (r.ok) {
    revalidatePath('/bank');
    revalidatePath('/bank/verwerken');
  }
  return r;
}
