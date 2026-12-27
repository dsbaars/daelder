import { createHash, randomUUID } from 'node:crypto';
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BtcpayDataError, type BtcpayInvoice, type ProviderTransaction, btcpayTransactions } from '@/core/btcpay';
import { MoneyError } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import { today } from '@/core/today';
import { shiftDate } from '@/core/vat-closing';
import { administrations, bankAccounts, bankImports, bankTransactions, paymentConnections } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { checkBtcpayKey, fetchBtcpayInvoices } from '@/lib/payment-providers/btcpay';
import { ProviderRequestError, normalizeServerUrl } from '@/lib/payment-providers/http';
import { consume } from '@/lib/rate-limit';
import { SecretsError, assertSecretsAvailable, decryptSecret, encryptSecret } from '@/lib/secrets';
import { type BankAccount, type BankTransaction, getBankTransaction, insertBankAccount, listBankAccounts, lockedThroughDate, takePeriodGuard } from './bank';
import { type Ctx, ServiceError, notFound } from './context';
import { mutate, parseInput, read, requirePermission } from './run';
import { inUserTurn } from './upload-limit';

/**
 * Accounts at a payment provider (issue #42, B180-B186). Such an account is a bank account without an IBAN: its
 * transactions are fetched instead of imported from a file, and from there on everything is the bank flow. Nothing
 * is booked here. The network is never used inside a database transaction.
 */

const uuid = z.uuid();
const PROVIDER = 'btcpay';
const storeId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/, 'Dit is geen store-ID.');
const apiKey = z.string().trim().regex(/^[\x21-\x7e]{20,200}$/, 'Dit is geen API-sleutel.');
const serverUrl = z.string().trim().min(1).max(300);

const warningSchema = z.object({ code: z.string(), message: z.string() });
type Warning = z.infer<typeof warningSchema>;

const some = (names: readonly string[]) => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` en ${names.length - 5} andere` : ''}`;

/** Which row a key belongs to; a key copied to another row does not decrypt. */
const secretContext = (ctx: Ctx, connectionId: string) => `payment_connections:${ctx.administrationId}:${connectionId}`;

/** What went wrong at the provider or with the key, as something the user can act on. */
async function understandable<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ProviderRequestError || e instanceof SecretsError) throw new ServiceError('validation', e.message);
    // An amount that is too large to be money is just as strange an answer.
    if (e instanceof BtcpayDataError || e instanceof MoneyError) throw new ServiceError('validation', 'BTCPay Server gaf een antwoord dat Daelder niet begrijpt. Er is niets opgehaald. Is de server net bijgewerkt, meld het dan.', e.message);
    throw e;
  }
}

/** Every contact with a provider: one at a time per user, and not too often. */
function atProvider<T>(ctx: Ctx, fn: () => Promise<T>): Promise<T> {
  const wait = consume('providerUser', ctx.userId);
  if (wait) throw new ServiceError('rate_limited', `Er is te vaak achter elkaar contact gezocht met de betaalprovider. Probeer het over ${Math.ceil(wait / 60)} minuten opnieuw.`);
  return inUserTurn(ctx, 'provider', 1, fn);
}

const permissionWarnings = (tooMany: readonly string[]): Warning[] =>
  tooMany.length ? [{ code: 'key_too_broad', message: `Deze API-sleutel mag meer dan nodig is: ${some(tooMany)}. Maak liever een sleutel die alleen facturen en betaalverzoeken mag bekijken.` }] : [];

async function accountOf(ctx: Ctx, id: string): Promise<BankAccount> {
  return (await listBankAccounts(ctx, { includeArchived: true })).items.find((a) => a.id === id)!;
}

// ===== Connecting (UI only: keys never go through MCP) =====

export const createPaymentConnectionInput = z
  .object({ name: z.string().trim().min(1).max(100).default('BTCPay Server'), serverUrl, storeId, apiKey, importStartDate: z.iso.date().optional() })
  .strict();

export async function createPaymentConnection(ctx: Ctx, input: z.input<typeof createPaymentConnectionInput>): Promise<{ account: BankAccount; warnings: Warning[] }> {
  const { apiKey: secret, ...data } = parseInput(createPaymentConnectionInput, input);
  await requirePermission(ctx, 'payment_connection.create');
  const url = await understandable(() => {
    assertSecretsAvailable();
    return normalizeServerUrl(data.serverUrl);
  });
  const { tooMany } = await atProvider(ctx, () => understandable(() => checkBtcpayKey({ serverUrl: url, storeId: data.storeId, apiKey: secret })));
  const id = await mutate(ctx, { action: 'payment_connection.create', entityType: 'bank_account', input: { ...data, serverUrl: url } }, async (tx) => {
    await takePeriodGuard(tx, ctx);
    const [same] = await tx.select({ id: paymentConnections.id }).from(paymentConnections).where(and(eq(paymentConnections.administrationId, ctx.administrationId), eq(paymentConnections.externalAccount, data.storeId)));
    if (same) throw new ServiceError('conflict', 'Deze store is al gekoppeld. Zet een ontkoppelde of gearchiveerde rekening terug in plaats van een nieuwe te maken.');
    // Nothing can be booked in a closed or imported period, so by default the account starts after it.
    const [adm] = await tx.select({ start: administrations.bookkeepingStartDate }).from(administrations).where(eq(administrations.id, ctx.administrationId));
    const locked = await lockedThroughDate(tx, ctx);
    const starts = [data.importStartDate ?? adm?.start ?? null, locked ? shiftDate(locked, 1) : null].filter((d) => d !== null).sort();
    const account = await insertBankAccount(tx, ctx, { provider: PROVIDER, name: data.name, importStartDate: starts.at(-1) ?? null });
    const connectionId = (await tx.execute<{ id: string }>(sql`select uuidv7() as id`)).rows[0]!.id;
    await tx.insert(paymentConnections).values({
      id: connectionId,
      administrationId: ctx.administrationId,
      bankAccountId: account.id,
      externalAccount: data.storeId,
      serverUrl: url,
      secretCiphertext: encryptSecret(secret, secretContext(ctx, connectionId)),
    });
    return { result: account.id, entityId: account.id, summary: { provider: PROVIDER, serverUrl: url, storeId: data.storeId } };
  });
  return { account: await accountOf(ctx, id), warnings: permissionWarnings(tooMany) };
}

async function loadConnection(tx: Tx, ctx: Ctx, bankAccountId: string, lock = false) {
  const query = tx
    .select({ c: paymentConnections, a: bankAccounts })
    .from(paymentConnections)
    .innerJoin(bankAccounts, and(eq(bankAccounts.administrationId, paymentConnections.administrationId), eq(bankAccounts.id, paymentConnections.bankAccountId)))
    .where(and(eq(paymentConnections.administrationId, ctx.administrationId), eq(paymentConnections.bankAccountId, bankAccountId)));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw notFound('Rekening bij een betaalprovider');
  return row;
}

export const updatePaymentConnectionInput = z.object({ bankAccountId: uuid, serverUrl: serverUrl.optional(), apiKey }).strict();

/** A new key, and a new address when the server moved. The address never changes without the key: it is where the key is sent. */
export async function updatePaymentConnection(ctx: Ctx, input: z.input<typeof updatePaymentConnectionInput>): Promise<{ account: BankAccount; warnings: Warning[] }> {
  const { apiKey: secret, ...data } = parseInput(updatePaymentConnectionInput, input);
  await requirePermission(ctx, 'payment_connection.update');
  const { c } = await read(ctx, (tx) => loadConnection(tx, ctx, data.bankAccountId));
  const url = await understandable(() => {
    assertSecretsAvailable();
    return normalizeServerUrl(data.serverUrl ?? c.serverUrl);
  });
  const { tooMany } = await atProvider(ctx, () => understandable(() => checkBtcpayKey({ serverUrl: url, storeId: c.externalAccount, apiKey: secret })));
  await mutate(ctx, { action: 'payment_connection.update', entityType: 'bank_account', input: { ...data, serverUrl: url } }, async (tx) => {
    await loadConnection(tx, ctx, data.bankAccountId, true);
    await tx
      .update(paymentConnections)
      .set({ serverUrl: url, secretCiphertext: encryptSecret(secret, secretContext(ctx, c.id)), updatedAt: new Date() })
      .where(and(eq(paymentConnections.administrationId, ctx.administrationId), eq(paymentConnections.id, c.id)));
    return { result: null, entityId: data.bankAccountId, summary: { serverUrl: url, serverChanged: url !== c.serverUrl } };
  });
  return { account: await accountOf(ctx, data.bankAccountId), warnings: permissionWarnings(tooMany) };
}

/** Removes the key. The account, its transactions and bookings stay. */
export async function disconnectPaymentConnection(ctx: Ctx, input: { bankAccountId: string }): Promise<BankAccount> {
  const data = parseInput(z.object({ bankAccountId: uuid }).strict(), input);
  await mutate(ctx, { action: 'payment_connection.disconnect', entityType: 'bank_account', input: data }, async (tx) => {
    const { c } = await loadConnection(tx, ctx, data.bankAccountId, true);
    await tx.update(paymentConnections).set({ secretCiphertext: null, updatedAt: new Date() }).where(and(eq(paymentConnections.administrationId, ctx.administrationId), eq(paymentConnections.id, c.id)));
    return { result: null, entityId: data.bankAccountId };
  });
  return accountOf(ctx, data.bankAccountId);
}

// ===== Fetching =====

export const fetchResultSchema = z.object({
  bankAccountId: z.uuid(),
  importId: z.uuid().nullable().describe('Leeg als er niets nieuws was en niets te melden.'),
  insertedCount: z.number().int().describe('Nieuwe transacties, nog onverwerkt.'),
  duplicateCount: z.number().int().describe('Stonden al in de administratie.'),
  skippedCount: z.number().int().describe('Van voor de startdatum van de rekening.'),
  pendingCount: z.number().int().describe('Facturen bij de provider waarop wel betaald is, maar die nog niet definitief zijn. Die komen een volgende keer.'),
  warnings: z.array(warningSchema),
});
export type FetchResult = z.infer<typeof fetchResultSchema>;

export const fetchProviderTransactionsInput = z.object({ bankAccountId: uuid, idempotencyKey: z.string().min(1).max(200).optional() }).strict();

const dedupeKey = (material: string) => createHash('sha256').update(material).digest('hex');

function readInvoices(invoices: readonly BtcpayInvoice[]) {
  const transactions: ProviderTransaction[] = [];
  const skipped: Record<'currency' | 'no_payment', string[]> = { currency: [], no_payment: [] };
  let pendingCount = 0;
  for (const invoice of invoices) {
    const r = btcpayTransactions(invoice);
    transactions.push(...r.transactions);
    if (r.skipped === 'open') pendingCount += invoice.paymentMethods.some((m) => m.payments.length > 0) ? 1 : 0;
    else if (r.skipped) skipped[r.skipped].push(invoice.id);
  }
  transactions.sort((a, b) => (a.bookingDate < b.bookingDate ? -1 : a.bookingDate > b.bookingDate ? 1 : 0));
  const warnings: Warning[] = [];
  if (skipped.currency.length) warnings.push({ code: 'other_currency', message: `Niet opgehaald, want niet in euro's: factuur ${some(skipped.currency)} in BTCPay Server. Voeg deze betalingen zelf toe, met het bedrag in euro's. Deze melding komt niet elke keer terug.` });
  if (skipped.no_payment.length) warnings.push({ code: 'marked_as_paid', message: `In BTCPay Server met de hand op betaald gezet, zonder betaling: factuur ${some(skipped.no_payment)}. Er is dus niets ontvangen op deze rekening.` });
  return { transactions, pendingCount, warnings };
}

/** Fetches what is new since the last time. Doing it again adds nothing twice: every payment has a fixed id. */
export async function fetchProviderTransactions(ctx: Ctx, input: z.input<typeof fetchProviderTransactionsInput>): Promise<FetchResult> {
  const { idempotencyKey, ...data } = parseInput(fetchProviderTransactionsInput, input);
  await requirePermission(ctx, 'payment_connection.fetch');
  return atProvider(ctx, async () => {
    const { c, a } = await read(ctx, (tx) => loadConnection(tx, ctx, data.bankAccountId));
    if (a.archivedAt) throw new ServiceError('validation', 'Deze rekening is gearchiveerd.');
    if (!c.secretCiphertext) throw new ServiceError('validation', 'Deze rekening is ontkoppeld. Een eigenaar kan een nieuwe API-sleutel invullen.');
    const ciphertext = c.secretCiphertext;
    // BTCPay filters on when an invoice was made, and one from before the start date can be paid after it.
    const since = c.fetchFrom ?? new Date(`${a.importStartDate ? shiftDate(a.importStartDate, -90) : '2009-01-03'}T00:00:00Z`);
    const { transactions, pendingCount, warnings, fetchFrom } = await understandable(async () => {
      const r = await fetchBtcpayInvoices({ serverUrl: c.serverUrl, storeId: c.externalAccount, apiKey: decryptSecret(ciphertext, secretContext(ctx, c.id)) }, since);
      return { ...readInvoices(r.invoices), fetchFrom: r.fetchFrom };
    });
    return mutate(ctx, { action: 'payment_connection.fetch', entityType: 'bank_account', input: data, idempotencyKey }, async (tx) => {
      // The shared period guard first, as for a bank file (B40).
      await takePeriodGuard(tx, ctx);
      const now = await loadConnection(tx, ctx, data.bankAccountId, true);
      if (now.a.archivedAt || now.c.secretCiphertext !== ciphertext || now.a.importStartDate !== a.importStartDate) throw new ServiceError('conflict', 'De rekening is intussen gewijzigd. Haal de transacties opnieuw op.');
      const wanted = transactions.filter((t) => !a.importStartDate || t.bookingDate >= a.importStartDate).map((t) => ({ ...t, key: dedupeKey(`${PROVIDER}|${t.externalId}`) }));
      const stored = new Set(
        wanted.length === 0
          ? []
          : (await tx.select({ key: bankTransactions.dedupeKey }).from(bankTransactions).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.bankAccountId, a.id), gte(bankTransactions.bookingDate, wanted[0]!.bookingDate)))).map((r) => r.key),
      );
      const fresh = wanted.filter((t) => !stored.has(t.key));
      const lockedThrough = await lockedThroughDate(tx, ctx);
      const locked = fresh.filter((t) => lockedThrough && t.bookingDate <= lockedThrough);
      if (locked.length > 0) {
        throw new ServiceError(
          'validation',
          `${locked.length} betaling(en) vanaf ${formatDateNl(locked[0]!.bookingDate)} vallen in een afgesloten of geïmporteerde periode (tot en met ${formatDateNl(lockedThrough!)}) en staan nog niet in de administratie. Er is niets opgehaald. ` +
            `Heropen die periode met het heropenscript (docs/deploy.md), of zet de startdatum van deze rekening op ${formatDateNl(shiftDate(lockedThrough!, 1))} als deze betalingen al op een andere manier zijn geboekt.`,
        );
      }
      const notices = [...warnings];
      // An invoice that cannot come in is named once, so that is kept with the import too.
      const importId = fresh.length > 0 || notices.length > 0 ? (await tx.execute<{ id: string }>(sql`select uuidv7() as id`)).rows[0]!.id : null;
      if (fresh.length > 0) {
        for (let i = 0; i < fresh.length; i += 500) {
          await tx.insert(bankTransactions).values(
            fresh.slice(i, i + 500).map((t) => ({
              administrationId: ctx.administrationId,
              bankAccountId: a.id,
              importId: importId!,
              bookingDate: t.bookingDate,
              valueDate: t.bookingDate,
              amountCents: t.amountCents,
              counterpartyName: t.counterpartyName,
              description: t.description,
              bankReference: t.externalId,
              dedupeKey: t.key,
              dedupeSeq: 0,
              raw: t.raw,
            })),
          );
        }
        const vatClosed = await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from bank_transactions t
           where t.administration_id = ${ctx.administrationId} and t.import_id = ${importId}::uuid
             and exists (select 1 from period_locks p where p.administration_id = t.administration_id and p.kind = 'vat' and p.released_at is null
                          and t.booking_date between p.start_date and p.end_date)`);
        if (vatClosed.rows[0]!.n > 0) notices.push({ code: 'vat_period_closed', message: `${vatClosed.rows[0]!.n} transactie(s) vallen in een kwartaal waarvan de btw al is afgesloten: die kunnen alleen zonder btw worden geboekt.` });
      }
      const result: FetchResult = { bankAccountId: a.id, importId, insertedCount: fresh.length, duplicateCount: wanted.length - fresh.length, skippedCount: transactions.length - wanted.length, pendingCount, warnings: notices };
      if (importId) {
        await tx.insert(bankImports).values({
          id: importId,
          administrationId: ctx.administrationId,
          bankAccountId: a.id,
          format: PROVIDER,
          periodStart: fresh[0]?.bookingDate ?? today(),
          periodEnd: fresh.at(-1)?.bookingDate ?? today(),
          parsedCount: transactions.length,
          insertedCount: result.insertedCount,
          duplicateCount: result.duplicateCount,
          skippedCount: result.skippedCount,
          warnings: notices,
          createdByUserId: ctx.userId,
          createdVia: ctx.source,
        });
      }
      await tx.update(paymentConnections).set({ fetchFrom, lastFetchedAt: new Date() }).where(and(eq(paymentConnections.administrationId, ctx.administrationId), eq(paymentConnections.id, c.id)));
      return { result, entityId: a.id, summary: { inserted: result.insertedCount, duplicates: result.duplicateCount, skipped: result.skippedCount, warnings: notices.length } };
    });
  });
}

// ===== By hand =====

export const addProviderTransactionInput = z
  .object({
    bankAccountId: uuid,
    date: z.iso.date(),
    amountCents: z.number().int().refine((n) => n !== 0 && Number.isSafeInteger(n), 'Vul een bedrag in.'),
    description: z.string().trim().min(1).max(500),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

/**
 * A transaction the provider does not report, such as bitcoin that was sold or spent (B185). It comes in as
 * unprocessed and is booked like any other. It cannot be changed or removed; a mistake is put right with the
 * opposite amount.
 */
export async function addProviderTransaction(ctx: Ctx, input: z.input<typeof addProviderTransactionInput>): Promise<BankTransaction> {
  const { idempotencyKey, ...data } = parseInput(addProviderTransactionInput, input);
  const id = await mutate(ctx, { action: 'bank_transaction.add', entityType: 'bank_transaction', input: data, idempotencyKey }, async (tx) => {
    await takePeriodGuard(tx, ctx);
    const { a } = await loadConnection(tx, ctx, data.bankAccountId, true);
    if (a.archivedAt) throw new ServiceError('validation', 'Deze rekening is gearchiveerd.');
    if (data.date > today()) throw new ServiceError('validation', 'De datum ligt in de toekomst.');
    if (a.importStartDate && data.date < a.importStartDate) throw new ServiceError('validation', `Deze rekening begint op ${formatDateNl(a.importStartDate)}.`);
    const lockedThrough = await lockedThroughDate(tx, ctx);
    if (lockedThrough && data.date <= lockedThrough) throw new ServiceError('validation', `De periode tot en met ${formatDateNl(lockedThrough)} is afgesloten of geïmporteerd.`);
    const importId = (await tx.execute<{ id: string }>(sql`select uuidv7() as id`)).rows[0]!.id;
    const [row] = await tx
      .insert(bankTransactions)
      .values({
        administrationId: ctx.administrationId,
        bankAccountId: a.id,
        importId,
        bookingDate: data.date,
        valueDate: data.date,
        amountCents: data.amountCents,
        description: data.description,
        dedupeKey: dedupeKey(`manual|${randomUUID()}`),
        dedupeSeq: 0,
        raw: { addedByHand: 'true' },
      })
      .returning({ id: bankTransactions.id });
    await tx.insert(bankImports).values({ id: importId, administrationId: ctx.administrationId, bankAccountId: a.id, format: 'manual', periodStart: data.date, periodEnd: data.date, parsedCount: 1, insertedCount: 1, duplicateCount: 0, skippedCount: 0, createdByUserId: ctx.userId, createdVia: ctx.source });
    return { result: row!.id, entityId: row!.id, summary: { date: data.date, amountCents: data.amountCents } };
  });
  return getBankTransaction(ctx, id);
}
