import { type Cents, assertCents, sumCents } from './money';
import { EU_COUNTRIES, isIsoDate } from './sales-invoice';
import { type VatCodeDef, vatOnBase } from './vat';
import { type XmlElement, XmlError, child, children, decodeXml, parseXml, textAt } from './xml';

/**
 * Reads UBL 2.1 invoices (EN 16931, in the Netherlands NLCIUS) for the open items of a start with an opening
 * balance (B159-B164). Only reading, and only what an open item needs: the parties, the number, the dates, the
 * totals and the VAT breakdown. An embedded PDF stays in the file and is not looked at.
 *
 * Checked against the calculation rules of EN 16931 (docs.peppol.eu/poacc/billing/3.0, rules BR-CO-10 to BR-CO-17):
 * a file whose totals do not add up is refused, because nobody can tell which of its amounts is right.
 */

export class UblError extends Error {}

/** A subset of UNCL5305: the VAT categories of EN 16931 that a Dutch company can meet. */
const CATEGORIES = new Set(['S', 'Z', 'E', 'AE', 'K', 'G', 'O']);

export interface UblTaxSubtotal {
  /** S standard rate, Z 0%, E exempt, AE reverse charge, K goods to the EU, G export, O outside VAT. */
  category: string;
  rateBps: number;
  baseCents: Cents;
  vatCents: Cents;
}

export interface UblParty {
  name: string | null;
  kvkNumber: string | null;
  vatId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  countryCode: string | null;
  email: string | null;
  phone: string | null;
}

export interface UblDocument {
  /** A `CreditNote`, type code 381, or an `Invoice` with a negative total (often code 384). */
  isCredit: boolean;
  typeCode: string | null;
  number: string;
  issueDate: string;
  dueDate: string | null;
  deliveryDate: string | null;
  seller: UblParty;
  buyer: UblParty;
  vat: UblTaxSubtotal[];
  subtotalCents: Cents;
  vatCents: Cents;
  /** Including VAT, before what was paid already. */
  totalCents: Cents;
  prepaidCents: Cents;
  payableCents: Cents;
  /** The invoice a credit note refers to. Never the document itself, which some software writes there. */
  creditsNumber: string | null;
  /** Free text; at most a hint. */
  orderReference: string | null;
}

/** Markup characters that cost work. An embedded PDF is base64 and has none of them. */
const MAX_MARKUP = 300_000;

function assertSimple(xml: string): void {
  let n = 0;
  for (let i = 0; i < xml.length; i++) {
    const c = xml.charCodeAt(i);
    // < & " and '
    if ((c === 60 || c === 38 || c === 34 || c === 39) && ++n > MAX_MARKUP) throw new UblError('Het bestand is te ingewikkeld voor een factuur');
  }
}

/** A decimal as XML Schema writes it ("1234.5", "-0.10"), to hundredths, exactly. */
export function decimalToCents(input: string): number {
  const m = input.length <= 40 ? /^([+-])?(?=\.?\d)(\d*)(?:\.(\d*))?$/.exec(input) : null;
  if (!m) throw new UblError(`"${input.slice(0, 40)}" is geen bedrag`);
  const fraction = (m[3] ?? '').replace(/0+$/, '');
  if (fraction.length > 2) throw new UblError(`"${input}" heeft meer dan twee decimalen`);
  const abs = Number(BigInt(m[2] || '0') * 100n + BigInt(fraction.padEnd(2, '0')));
  if (!Number.isSafeInteger(abs)) throw new UblError(`"${input}" is te groot`);
  const value = m[1] === '-' && abs !== 0 ? -abs : abs;
  assertCents(value);
  return value;
}

const CURRENCY = 'EUR';

function amount(el: XmlElement | undefined, name: string): Cents | null {
  const found = child(el, name);
  const text = found?.text.trim();
  if (!found || !text) return null;
  const currency = found.attributes.currencyID;
  if (currency && currency !== CURRENCY) throw new UblError(`Alleen facturen in euro worden gelezen; ${name} is in ${currency.slice(0, 10)}`);
  try {
    return decimalToCents(text);
  } catch (e) {
    if (e instanceof UblError) throw new UblError(`${name}: ${e.message}`);
    throw e;
  }
}

function required(el: XmlElement | undefined, name: string): Cents {
  const v = amount(el, name);
  if (v === null) throw new UblError(`${name} ontbreekt`);
  return v;
}

/** xs:date allows a time zone after the date. */
function date(text: string | null, what: string): string | null {
  if (text === null) return null;
  const d = text.replace(/(Z|[+-]\d{2}:\d{2})$/, '');
  if (!isIsoDate(d)) throw new UblError(`De ${what} is geen geldige datum`);
  return d;
}

/** A VAT ID as it is compared: capitals, without spaces and dots. */
export const normalizeVatId = (s: string | null | undefined): string | null => (s ? s.replace(/[\s.-]/g, '').toUpperCase() || null : null);

const short = (s: string | null, max: number): string | null => (s ? s.replace(/\s+/g, ' ').slice(0, max) : null);

function party(el: XmlElement | undefined): UblParty {
  const p = child(el, 'Party');
  const legal = child(p, 'PartyLegalEntity');
  // 0106 is the Chamber of Commerce (ISO 6523); older Dutch files write NL:KVK.
  const ids = [child(legal, 'CompanyID'), ...children(p, 'PartyIdentification').map((i) => child(i, 'ID'))];
  const kvk = ids.find((i) => i && ['0106', 'NL:KVK', 'KVK'].includes((i.attributes.schemeID ?? '').toUpperCase()))?.text.replace(/\s/g, '') ?? '';
  const vat = children(p, 'PartyTaxScheme').find((t) => (textAt(t, 'TaxScheme', 'ID') ?? 'VAT').toUpperCase() === 'VAT');
  const address = child(p, 'PostalAddress');
  const street = [textAt(address, 'StreetName'), textAt(address, 'BuildingNumber')].filter(Boolean).join(' ') || null;
  const country = textAt(address, 'Country', 'IdentificationCode')?.toUpperCase() ?? null;
  return {
    name: short(textAt(p, 'PartyName', 'Name') ?? textAt(legal, 'RegistrationName'), 200),
    kvkNumber: /^\d{8}$/.test(kvk) ? kvk : null,
    vatId: normalizeVatId(textAt(vat, 'CompanyID'))?.slice(0, 20) ?? null,
    addressLine1: short(street, 200),
    addressLine2: short(textAt(address, 'AdditionalStreetName'), 200),
    postalCode: short(textAt(address, 'PostalZone'), 20),
    city: short(textAt(address, 'CityName'), 100),
    countryCode: country && /^[A-Z]{2}$/.test(country) ? country : null,
    email: short(textAt(p, 'Contact', 'ElectronicMail'), 200),
    phone: short(textAt(p, 'Contact', 'Telephone'), 40),
  };
}

/** Software may calculate VAT per line or from prices including VAT; EN 16931 leaves one euro for that (BR-CO-17). */
const VAT_TOLERANCE_CENTS = 100;

function taxBreakdown(root: XmlElement): { vat: UblTaxSubtotal[]; vatCents: Cents } {
  // A second total in the currency of the VAT administration abroad has no breakdown and is not ours.
  const totals = children(root, 'TaxTotal').filter((t) => (child(t, 'TaxAmount')?.attributes.currencyID ?? CURRENCY) === CURRENCY);
  const total = totals[0];
  const subtotals = children(total, 'TaxSubtotal');
  if (!total || totals.length > 1 || subtotals.length === 0) throw new UblError('De uitsplitsing van de btw ontbreekt');
  const vat = subtotals.map((s): UblTaxSubtotal => {
    const category = textAt(s, 'TaxCategory', 'ID') ?? '';
    if (!CATEGORIES.has(category)) throw new UblError(`Onbekende btw-categorie "${category.slice(0, 10)}"`);
    const percent = textAt(s, 'TaxCategory', 'Percent') ?? textAt(s, 'Percent');
    if (category === 'S' && percent === null) throw new UblError('Het btw-percentage ontbreekt');
    const rateBps = percent === null ? 0 : decimalToCents(percent);
    if (rateBps < 0 || rateBps > 10_000 || (category === 'S' ? rateBps === 0 : rateBps !== 0)) throw new UblError(`Het btw-percentage ${percent} past niet bij btw-categorie ${category}`);
    const baseCents = required(s, 'TaxableAmount');
    const vatCents = required(s, 'TaxAmount');
    if (rateBps === 0 ? vatCents !== 0 : Math.abs(vatCents - vatOnBase(baseCents, rateBps)) > VAT_TOLERANCE_CENTS) {
      throw new UblError(`De bedragen in het bestand kloppen niet: de btw past niet bij het percentage van ${rateBps / 100}%`);
    }
    return { category, rateBps, baseCents, vatCents };
  });
  return { vat, vatCents: required(total, 'TaxAmount') };
}

/** Parses a UBL invoice or credit note. Throws UblError on anything that would make the open item wrong. */
export function parseUbl(input: string | Uint8Array): UblDocument {
  let root: XmlElement;
  try {
    const xml = decodeXml(input);
    assertSimple(xml);
    root = parseXml(xml);
  } catch (e) {
    if (e instanceof XmlError) throw new UblError(`Dit is geen leesbaar XML-bestand: ${e.message}`);
    throw e;
  }
  if ((root.name !== 'Invoice' && root.name !== 'CreditNote') || !Object.values(root.attributes).includes(`urn:oasis:names:specification:ubl:schema:xsd:${root.name}-2`)) {
    throw new UblError('Dit is geen UBL-factuur');
  }
  const currency = textAt(root, 'DocumentCurrencyCode');
  if (!currency) throw new UblError('De valuta (DocumentCurrencyCode) ontbreekt');
  if (currency !== CURRENCY) throw new UblError(`Alleen facturen in euro worden gelezen; deze is in ${currency.slice(0, 10)}`);

  const number = textAt(root, 'ID');
  if (!number || number.length > 100) throw new UblError('Het factuurnummer ontbreekt of is te lang');
  const issueDate = date(textAt(root, 'IssueDate'), 'factuurdatum');
  if (!issueDate) throw new UblError('De factuurdatum ontbreekt');

  const { vat, vatCents } = taxBreakdown(root);
  const t = child(root, 'LegalMonetaryTotal');
  const subtotalCents = required(t, 'TaxExclusiveAmount');
  const totalCents = required(t, 'TaxInclusiveAmount');
  const payableCents = required(t, 'PayableAmount');
  const prepaidCents = amount(t, 'PrepaidAmount') ?? 0;
  const lineTotal = required(t, 'LineExtensionAmount');
  const wrong = (what: string) => new UblError(`De bedragen in het bestand kloppen niet: ${what}`);
  const lines = children(root, `${root.name}Line`);
  if (sumCents(lines.map((l) => required(l, 'LineExtensionAmount'))) !== lineTotal) throw wrong('de regels zijn samen niet het totaal van de regels');
  if (sumCents([lineTotal, -(amount(t, 'AllowanceTotalAmount') ?? 0), amount(t, 'ChargeTotalAmount') ?? 0]) !== subtotalCents) throw wrong('het totaal zonder btw past niet bij de regels');
  if (sumCents(vat.map((v) => v.baseCents)) !== subtotalCents) throw wrong('de btw-uitsplitsing is samen niet het totaal zonder btw');
  if (sumCents(vat.map((v) => v.vatCents)) !== vatCents) throw wrong('de btw-uitsplitsing is samen niet de totale btw');
  if (sumCents([subtotalCents, vatCents]) !== totalCents) throw wrong('het totaal met btw is niet het totaal zonder btw plus de btw');
  if (sumCents([totalCents, -prepaidCents, amount(t, 'PayableRoundingAmount') ?? 0]) !== payableCents) throw wrong('het te betalen bedrag past niet bij het totaal');

  const typeCode = textAt(root, `${root.name}TypeCode`);
  const references = children(root, 'BillingReference').map((b) => textAt(b, 'InvoiceDocumentReference', 'ID'));
  return {
    isCredit: root.name === 'CreditNote' || typeCode === '381' || totalCents < 0,
    typeCode: typeCode?.slice(0, 10) ?? null,
    number,
    issueDate,
    dueDate: date(textAt(root, 'DueDate') ?? textAt(root, 'PaymentMeans', 'PaymentDueDate'), 'vervaldatum'),
    deliveryDate: date(textAt(root, 'Delivery', 'ActualDeliveryDate'), 'leverdatum'),
    seller: party(child(root, 'AccountingSupplierParty')),
    buyer: party(child(root, 'AccountingCustomerParty')),
    vat,
    subtotalCents,
    vatCents,
    totalCents,
    prepaidCents,
    payableCents,
    creditsNumber: short(references.find((r) => r !== null && r !== number) ?? null, 100),
    orderReference: short(textAt(root, 'OrderReference', 'ID'), 200),
  };
}

/**
 * Whether a party in the file is this company. The KVK number decides when both have one: a VAT ID can be shared
 * (fiscal unity) and the one of a sole proprietorship changed in 2020. `unknown`: nothing to compare.
 */
export function companyMatch(party: Pick<UblParty, 'kvkNumber' | 'vatId'>, own: { kvkNumber: string | null; vatId: string | null }): 'match' | 'other' | 'unknown' {
  if (party.kvkNumber && own.kvkNumber) return party.kvkNumber === own.kvkNumber ? 'match' : 'other';
  const vatId = normalizeVatId(own.vatId);
  if (party.vatId && vatId) return party.vatId === vatId ? 'match' : 'other';
  return 'unknown';
}

type SalesCode = Pick<VatCodeDef, 'code' | 'direction' | 'rateBps' | 'mechanism' | 'baseRubric' | 'requiresCustomerVatId'>;

/**
 * The VAT code that fits a VAT group of the file, only when there is exactly one. The categories E, O, G and K are
 * used for different things (E for a business customer outside the EU, for example), so the user picks those.
 */
export function suggestSalesVatCode<T extends SalesCode>(group: Pick<UblTaxSubtotal, 'category' | 'rateBps'>, buyerCountry: string | null, codes: readonly T[]): T | null {
  const country = buyerCountry ?? 'NL';
  const fits = (c: T): boolean => {
    if (c.direction !== 'sales' || c.rateBps !== group.rateBps) return false;
    if (group.category === 'S') return c.mechanism === 'charged';
    if (c.mechanism !== 'none') return false;
    if (group.category === 'Z') return c.baseRubric === '1e' && !c.requiresCustomerVatId;
    if (group.category !== 'AE' || !c.requiresCustomerVatId) return false;
    if (country === 'NL') return c.baseRubric === '1e';
    return c.baseRubric === '3b' && (EU_COUNTRIES as readonly string[]).includes(country);
  };
  const found = codes.filter(fits);
  return found.length === 1 ? found[0]! : null;
}

/** Why a VAT code cannot belong to a VAT group of the file; null when it can. */
export function vatCodeRefusal(group: Pick<UblTaxSubtotal, 'rateBps'>, code: SalesCode): string | null {
  if (code.direction !== 'sales') return `${code.code} is geen btw-code voor verkoop.`;
  if (group.rateBps === 0 ? code.rateBps !== 0 || code.mechanism !== 'none' : code.rateBps !== group.rateBps || code.mechanism !== 'charged') {
    return `Btw-code ${code.code} past niet bij het tarief van ${group.rateBps / 100}% op de factuur.`;
  }
  return null;
}
