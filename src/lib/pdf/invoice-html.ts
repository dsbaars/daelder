import { formatAmount, formatCountry, formatInvoiceDate, formatPercentage, formatQuantityIn } from '@/core/invoice-format';
import { DEFAULT_LANGUAGE, type DateNotation, type Language } from '@/core/languages';
import { signedAmount } from '@/core/sales-invoice';
import { MESSAGES, translator } from '@/i18n/translator';

/** Everything printed on a sales invoice or credit note. Final invoices are rendered from their snapshot. */
export interface InvoiceView {
  kind: 'invoice' | 'credit_note';
  status: 'draft' | 'final';
  number: string | null;
  invoiceDate: string;
  deliveryDate: string | null;
  dueDate: string | null;
  reference: string | null;
  notes: string | null;
  seller: SellerSnapshot;
  buyer: BuyerSnapshot;
  lines: { description: string; quantityMilli: number; unit: string | null; unitPriceCents: number; lineTotalCents: number; vatRateBps: number; vatCode: string }[];
  vat: VatSnapshot;
  subtotalCents: number;
  vatCents: number;
  totalCents: number;
  logoDataUri?: string | null;
}

export interface SellerSnapshot {
  name: string;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  countryCode: string;
  kvkNumber: string | null;
  vatId: string | null;
  iban: string | null;
  email: string | null;
  phone: string | null;
  /** The footer for the language of the invoice, or the general one. */
  invoiceFooter: string | null;
  logoDocumentId: string | null;
  /** Both absent on an invoice from before it had a language (B156): it stays as it was printed then. */
  language?: Language;
  dateNotation?: DateNotation;
}

export interface BuyerSnapshot {
  companyName: string;
  attention: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  countryCode: string;
  vatId: string | null;
  kvkNumber: string | null;
}

export interface VatSnapshot {
  perCode: { code: string; name: string; rateBps: number; mechanism: 'charged' | 'reverse_charge' | 'none'; baseCents: number; vatCents: number; note: string | null }[];
  credited: { number: string; invoiceDate: string } | null;
  /** The seller files no VAT returns: nothing about VAT is printed (B110). Absent on every other invoice. */
  withoutVat?: true;
}

const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/** The countries that had a name before the names came from Intl, for invoices from then; others were printed as their code. */
const COUNTRY_NAMES: Record<string, string> = { NL: 'Nederland', BE: 'België', DE: 'Duitsland', FR: 'Frankrijk', LU: 'Luxemburg', AT: 'Oostenrijk', ES: 'Spanje', IT: 'Italië', IE: 'Ierland', DK: 'Denemarken', SE: 'Zweden', PL: 'Polen', PT: 'Portugal', FI: 'Finland' };

function address(p: { addressLine1: string | null; addressLine2: string | null; postalCode: string | null; city: string | null; countryCode: string }, home: string, country: (code: string) => string): string {
  const lines = [p.addressLine1, p.addressLine2, [p.postalCode, p.city].filter(Boolean).join('  ')];
  if (p.countryCode !== home) lines.push(country(p.countryCode));
  return lines.filter((l) => l && l.trim()).map(esc).join('<br>');
}

type VatLine = VatSnapshot['perCode'][number];

/**
 * The text of a VAT code, in the language of the invoice (B157). What the app itself supplied is translated: the text
 * "Btw verlegd" and the names of the standard codes. What a user wrote is printed as written, because the app does not
 * know what it says. So a code never gets a text that somebody did not mean.
 */
function vatNote(note: string | null, language: Language): string | null {
  if (note === null || language === DEFAULT_LANGUAGE) return note;
  return note.trim().toLowerCase() === MESSAGES.nl.invoice.reverseCharge.toLowerCase() ? translator(language, 'invoice')('reverseCharge') : note;
}

function vatName(c: VatLine, language: Language): string {
  const standard: Record<string, string> = MESSAGES.nl.invoice.vatCodes;
  const translated: Record<string, string> = MESSAGES[language].invoice.vatCodes;
  return (Object.hasOwn(standard, c.code) && standard[c.code] === c.name && translated[c.code]) || c.name;
}

/** "Verlegd" after the rate: in Dutch for every code with a text, as always; otherwise only when the text says so. */
const isReverseCharged = (c: VatLine | undefined, language: Language) => !!c?.note && (language === DEFAULT_LANGUAGE || /btw verlegd/i.test(c.note));

/** A self-contained HTML page (no external resources) that Chromium prints to A4. */
export function renderInvoiceHtml(v: InvoiceView): string {
  const withVat = !v.vat.withoutVat;
  const s = v.seller;
  const b = v.buyer;
  const language = s.language ?? DEFAULT_LANGUAGE;
  const t = translator(language, 'invoice');
  const kind = v.kind === 'credit_note' ? 'creditNote' : 'invoice';
  const amount = (cents: number) => formatAmount(signedAmount(v.kind, cents), language);
  const money = (cents: number) => esc(amount(cents));
  const pct = (bps: number) => formatPercentage(bps, language);
  const date = (d: string) => formatInvoiceDate(d, language, s.dateNotation ?? 'numeric');
  const country = (code: string) => (s.language ? formatCountry(code, language) : (COUNTRY_NAMES[code] ?? code));
  const title = t(`title.${kind}`);
  const reverse = v.vat.perCode.filter((c) => c.note);
  const notes = [...new Set(reverse.map((c) => vatNote(c.note, language)))];
  const rows = v.lines
    .map(
      (l) => `<tr>
        <td>${esc(l.description).replace(/\n/g, '<br>')}</td>
        <td class="num">${esc(formatQuantityIn(l.quantityMilli, language))}${l.unit ? ` ${esc(l.unit)}` : ''}</td>
        <td class="num">${esc(formatAmount(l.unitPriceCents, language))}</td>
        ${withVat ? `<td class="num">${esc(isReverseCharged(v.vat.perCode.find((c) => c.code === l.vatCode), language) ? t('rateReverseCharged', { rate: pct(l.vatRateBps) }) : pct(l.vatRateBps))}</td>` : ''}
        <td class="num">${money(l.lineTotalCents)}</td>
      </tr>`,
    )
    .join('');
  const vatRows = v.vat.perCode
    .map(
      (c) => `<tr>
        <td>${esc(c.mechanism === 'charged' ? t('vatCharged', { rate: pct(c.rateBps), amount: amount(c.baseCents) }) : t('vatNotCharged', { reason: vatNote(c.note, language) ?? vatName(c, language), amount: amount(c.baseCents) }))}</td>
        <td class="num">${money(c.vatCents)}</td>
      </tr>`,
    )
    .join('');
  const payment = { amount: amount(v.totalCents), date: v.dueDate ? date(v.dueDate) : '', number: v.number ?? t('payment.unknownNumber') };
  return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><title>${esc(title)} ${esc(v.number ?? t('draft.title'))}</title>
<style>
  @page { size: A4; margin: 18mm 16mm 20mm; }
  * { box-sizing: border-box; }
  body { font-family: Helvetica, Arial, sans-serif; font-size: 10pt; color: #1a1a1a; margin: 0; }
  header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 14mm; }
  header img { max-height: 22mm; max-width: 60mm; }
  .seller { text-align: right; line-height: 1.45; }
  h1 { font-size: 20pt; font-weight: 600; margin: 0 0 6mm; }
  .parties { display: flex; justify-content: space-between; margin-bottom: 10mm; }
  .buyer { line-height: 1.45; }
  dl { display: grid; grid-template-columns: auto auto; gap: 1mm 6mm; margin: 0; }
  dt { color: #666; } dd { margin: 0; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-weight: 600; border-bottom: 1px solid #999; padding: 2mm 1mm; }
  td { padding: 2mm 1mm; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
  .num { text-align: right; white-space: nowrap; }
  .totals { width: 55%; margin-left: auto; margin-top: 6mm; }
  .totals td { border: none; padding: 1mm; }
  .totals tr.total td { font-weight: 700; border-top: 1px solid #999; padding-top: 2mm; }
  .note { margin-top: 8mm; padding: 3mm; border: 1px solid #ccc; }
  .draft { position: fixed; top: 40%; left: 10%; font-size: 72pt; color: rgba(200,0,0,.12); transform: rotate(-25deg); }
  footer { margin-top: 12mm; color: #555; font-size: 9pt; line-height: 1.5; }
</style></head>
<body>
${v.status === 'draft' ? `<div class="draft">${esc(t('draft.mark'))}</div>` : ''}
<header>
  <div>${v.logoDataUri ? `<img src="${esc(v.logoDataUri)}" alt="">` : ''}</div>
  <div class="seller"><strong>${esc(s.name)}</strong><br>${address(s, 'NL', country)}${s.email ? `<br>${esc(s.email)}` : ''}${s.phone ? `<br>${esc(s.phone)}` : ''}<br>
    ${esc(t('kvkNumber', { number: s.kvkNumber ?? '' }))}${withVat || s.vatId ? `<br>${esc(t('vatId', { id: s.vatId ?? '' }))}` : ''}${s.iban ? `<br>${esc(t('iban', { iban: s.iban }))}` : ''}</div>
</header>
<h1>${esc(title)}</h1>
<div class="parties">
  <div class="buyer"><strong>${esc(b.companyName)}</strong>${b.attention ? `<br>${esc(t('attention', { name: b.attention }))}` : ''}<br>${address(b, s.countryCode, country)}${b.vatId ? `<br>${esc(t('vatId', { id: b.vatId }))}` : ''}${b.kvkNumber ? `<br>${esc(t('kvkNumber', { number: b.kvkNumber }))}` : ''}</div>
  <dl>
    <dt>${esc(t(`number.${kind}`))}</dt><dd>${esc(v.number ?? t('draft.number'))}</dd>
    <dt>${esc(t(`date.${kind}`))}</dt><dd>${esc(date(v.invoiceDate))}</dd>
    <dt>${esc(t('deliveryDate'))}</dt><dd>${esc(date(v.deliveryDate ?? v.invoiceDate))}</dd>
    ${v.dueDate && v.kind === 'invoice' ? `<dt>${esc(t('dueDate'))}</dt><dd>${esc(date(v.dueDate))}</dd>` : ''}
    ${v.reference ? `<dt>${esc(t('reference'))}</dt><dd>${esc(v.reference)}</dd>` : ''}
  </dl>
</div>
${v.vat.credited ? `<p>${esc(t('credits', { number: v.vat.credited.number, date: date(v.vat.credited.invoiceDate) }))}</p>` : ''}
<table>
  <thead><tr><th>${esc(t('columns.description'))}</th><th class="num">${esc(t('columns.quantity'))}</th><th class="num">${esc(t('columns.unitPrice'))}</th>${withVat ? `<th class="num">${esc(t('columns.vat'))}</th><th class="num">${esc(t('columns.amountExclVat'))}</th>` : `<th class="num">${esc(t('columns.amount'))}</th>`}</tr></thead>
  <tbody>${rows}</tbody>
</table>
<table class="totals">
  ${withVat ? `<tr><td>${esc(t('subtotal'))}</td><td class="num">${money(v.subtotalCents)}</td></tr>
  ${vatRows}` : ''}
  <tr class="total"><td>${esc(t(`total.${kind}`))}</td><td class="num">${money(v.totalCents)}</td></tr>
</table>
${notes.length ? `<div class="note">${notes.map((n) => `<strong>${esc(n)}</strong>`).join('<br>')}<br>${esc(t('customerVatId', { id: b.vatId ?? '' }))}<br>${esc(t('supplierVatId', { id: s.vatId ?? '' }))}</div>` : ''}
${v.notes ? `<p>${esc(v.notes).replace(/\n/g, '<br>')}</p>` : ''}
<footer>
  ${v.kind === 'invoice' && v.dueDate ? `${esc(s.iban ? t('payment.transfer', { ...payment, iban: s.iban, name: s.name }) : t('payment.noIban', payment))}<br>` : ''}
  ${s.invoiceFooter ? esc(s.invoiceFooter).replace(/\n/g, '<br>') : ''}
</footer>
</body></html>`;
}
