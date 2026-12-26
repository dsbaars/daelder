import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DATE_NOTATIONS, type DateNotation, LANGUAGES, LANGUAGE_CODES, type Language } from '@/core/languages';
import { invoiceLanguageSettings } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type Ctx } from './context';
import { mutate, parseInput, read } from './run';

/** The date notation and footer per invoice language (B156): settings of the owner, so not available via MCP. */

export interface InvoiceLanguageSettings {
  language: Language;
  dateNotation: DateNotation;
  /** Null: the general footer. */
  footer: string | null;
}

/** Every supported language, with its defaults when nothing was chosen. */
export async function listInvoiceLanguages(ctx: Ctx): Promise<InvoiceLanguageSettings[]> {
  return read(ctx, async (tx) => {
    const rows = await tx.select().from(invoiceLanguageSettings).where(eq(invoiceLanguageSettings.administrationId, ctx.administrationId));
    return LANGUAGE_CODES.map((language) => {
      const row = rows.find((r) => r.language === language);
      return { language, dateNotation: row?.dateNotation ?? LANGUAGES[language].defaultDateNotation, footer: row?.footer ?? null };
    });
  });
}

const settingsInput = z
  .object({
    language: z.enum(LANGUAGE_CODES),
    dateNotation: z.enum(DATE_NOTATIONS),
    footer: z.string().trim().max(1000).transform((s) => (s === '' ? null : s)).nullable(),
  })
  .strict();

export const updateInvoiceLanguagesInput = z.object({ languages: z.array(settingsInput).min(1).max(LANGUAGE_CODES.length) }).strict();

/** Saves the given languages. Final invoices keep the notation and footer they were made with. */
export async function updateInvoiceLanguages(ctx: Ctx, input: z.input<typeof updateInvoiceLanguagesInput>): Promise<void> {
  const { languages } = parseInput(updateInvoiceLanguagesInput, input);
  await mutate(ctx, { action: 'administration.invoice_languages', entityType: 'administration', input: { languages } }, async (tx) => {
    for (const { language, ...set } of languages) {
      await tx
        .insert(invoiceLanguageSettings)
        .values({ administrationId: ctx.administrationId, language, ...set })
        .onConflictDoUpdate({ target: [invoiceLanguageSettings.administrationId, invoiceLanguageSettings.language], set });
    }
    return { result: undefined, entityId: ctx.administrationId, summary: { languages: languages.map((l) => l.language) } };
  });
}

/** How an invoice in this language is printed now: part of its snapshot once it is final. */
export async function loadInvoicePresentation(tx: Tx, administration: { id: string; invoiceFooter: string | null }, language: Language): Promise<{ language: Language; dateNotation: DateNotation; invoiceFooter: string | null }> {
  const [row] = await tx
    .select()
    .from(invoiceLanguageSettings)
    .where(and(eq(invoiceLanguageSettings.administrationId, administration.id), eq(invoiceLanguageSettings.language, language)));
  return { language, dateNotation: row?.dateNotation ?? LANGUAGES[language].defaultDateNotation, invoiceFooter: row?.footer ?? administration.invoiceFooter };
}
