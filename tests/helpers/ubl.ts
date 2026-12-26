/**
 * Invented UBL 2.1 / NLCIUS documents with the structure of a real export: an embedded PDF, KVK numbers and VAT IDs
 * on both parties, and a credit note as `Invoice` with type code 384 that refers to itself. No data from fixtures/.
 */

export interface UblPartySpec {
  name?: string;
  kvk?: string | null;
  vatId?: string | null;
  street?: string | null;
  postalCode?: string;
  city?: string;
  country?: string;
  email?: string;
}

export interface UblSpec {
  root?: 'Invoice' | 'CreditNote';
  typeCode?: string | null;
  number?: string;
  date?: string;
  dueDate?: string | null;
  currency?: string;
  seller?: UblPartySpec;
  buyer?: UblPartySpec;
  /** Category, percentage as written in the file, base and VAT in cents. */
  vat?: [category: string, percent: string | null, base: number, vat: number][];
  /** Overrides for totals that do not add up. */
  totals?: Partial<{ line: number; exclusive: number; tax: number; inclusive: number; prepaid: number; rounding: number; payable: number }>;
  lines?: number[];
  billingReference?: string | null;
  orderReference?: string | null;
  /** The embedded PDF, base64. */
  attachment?: string | null;
  /** Raw XML right after the opening tag. */
  extra?: string;
  prolog?: string;
}

export const OWN: Required<Pick<UblPartySpec, 'name' | 'kvk' | 'vatId'>> = { name: 'Voorbeeldstudio', kvk: '12345678', vatId: 'NL001234567B01' };

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const money = (cents: number) => `${cents < 0 ? '-' : ''}${Math.trunc(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

function party(p: UblPartySpec): string {
  return `<cac:Party>
      <cac:PartyName><cbc:Name>${escape(p.name ?? '')}</cbc:Name></cac:PartyName>
      <cac:PostalAddress>${p.street === null ? '' : `<cbc:StreetName>${escape(p.street ?? 'Dorpsstraat 1')}</cbc:StreetName>`}<cbc:CityName>${p.city ?? 'Utrecht'}</cbc:CityName><cbc:PostalZone>${p.postalCode ?? '3511 AA'}</cbc:PostalZone><cac:Country><cbc:IdentificationCode>${p.country ?? 'NL'}</cbc:IdentificationCode></cac:Country></cac:PostalAddress>
      ${p.vatId ? `<cac:PartyTaxScheme><cbc:CompanyID>${p.vatId}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>` : ''}
      <cac:PartyLegalEntity><cbc:RegistrationName>${escape(p.name ?? '')}</cbc:RegistrationName>${p.kvk ? `<cbc:CompanyID schemeID="0106">${p.kvk}</cbc:CompanyID>` : ''}</cac:PartyLegalEntity>
      ${p.email ? `<cac:Contact><cbc:ElectronicMail>${p.email}</cbc:ElectronicMail></cac:Contact>` : ''}
    </cac:Party>`;
}

export function ubl(spec: UblSpec = {}): string {
  const root = spec.root ?? 'Invoice';
  const cur = spec.currency ?? 'EUR';
  const amount = (tag: string, cents: number) => `<cbc:${tag} currencyID="${cur}">${money(cents)}</cbc:${tag}>`;
  const vat = spec.vat ?? [['S', '21.00', 10000, 2100]];
  const exclusive = spec.totals?.exclusive ?? sum(vat.map((v) => v[2]));
  const tax = spec.totals?.tax ?? sum(vat.map((v) => v[3]));
  const inclusive = spec.totals?.inclusive ?? exclusive + tax;
  const payable = spec.totals?.payable ?? inclusive - (spec.totals?.prepaid ?? 0) + (spec.totals?.rounding ?? 0);
  const line = spec.totals?.line ?? exclusive;
  const lines = spec.lines ?? vat.map((v) => v[2]);
  const type = spec.typeCode === undefined ? (root === 'Invoice' ? '380' : '381') : spec.typeCode;
  const category = (c: string, percent: string | null) => `<cbc:ID>${c}</cbc:ID>${percent === null ? '' : `<cbc:Percent>${percent}</cbc:Percent>`}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>`;
  return `${spec.prolog ?? '<?xml version="1.0" encoding="UTF-8"?>'}
<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">${spec.extra ?? ''}
  <cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:fdc:nen.nl:nlcius:v1.0</cbc:CustomizationID>
  <cbc:ID>${escape(spec.number ?? 'F2025-0042')}</cbc:ID>
  <cbc:IssueDate>${spec.date ?? '2025-12-10'}</cbc:IssueDate>
  ${spec.dueDate === null ? '' : `<cbc:DueDate>${spec.dueDate ?? '2026-01-09'}</cbc:DueDate>`}
  ${type === null ? '' : `<cbc:${root}TypeCode>${type}</cbc:${root}TypeCode>`}
  <cbc:DocumentCurrencyCode>${cur}</cbc:DocumentCurrencyCode>
  ${spec.orderReference ? `<cac:OrderReference><cbc:ID>${escape(spec.orderReference)}</cbc:ID></cac:OrderReference>` : ''}
  ${spec.billingReference ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${escape(spec.billingReference)}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>` : ''}
  ${spec.attachment === null ? '' : `<cac:AdditionalDocumentReference><cbc:ID>factuur.pdf</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="application/pdf" filename="factuur.pdf">${spec.attachment ?? 'JVBERi0xLjQKJSVFT0YK'}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>`}
  <cac:AccountingSupplierParty>${party(spec.seller ?? OWN)}</cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>${party(spec.buyer ?? { name: 'Klant Zonnebloem B.V.', kvk: '87654321', vatId: 'NL987654321B01' })}</cac:AccountingCustomerParty>
  <cac:TaxTotal>${amount('TaxAmount', tax)}
    ${vat.map(([c, percent, base, v]) => `<cac:TaxSubtotal>${amount('TaxableAmount', base)}${amount('TaxAmount', v)}<cac:TaxCategory>${category(c, percent)}</cac:TaxCategory></cac:TaxSubtotal>`).join('\n    ')}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>${amount('LineExtensionAmount', line)}${amount('TaxExclusiveAmount', exclusive)}${amount('TaxInclusiveAmount', inclusive)}${spec.totals?.prepaid === undefined ? '' : amount('PrepaidAmount', spec.totals.prepaid)}${spec.totals?.rounding === undefined ? '' : amount('PayableRoundingAmount', spec.totals.rounding)}${amount('PayableAmount', payable)}</cac:LegalMonetaryTotal>
  ${lines.map((l, i) => `<cac:${root}Line><cbc:ID>${i + 1}</cbc:ID>${amount('LineExtensionAmount', l)}<cac:Item><cbc:Name>Werkzaamheden</cbc:Name></cac:Item></cac:${root}Line>`).join('\n  ')}
</${root}>`;
}

export const ublBytes = (spec: UblSpec = {}): Uint8Array => new TextEncoder().encode(ubl(spec));

/** A credit note as a real export has it: an `Invoice` with code 384, negative amounts and a reference to itself. */
export const ublCredit384 = (number: string, base: number, vat: number, original: string | null = null, seller?: UblPartySpec): UblSpec => ({
  typeCode: '384', number, billingReference: number, orderReference: original, vat: [['S', '21.00', -base, -vat]], ...(seller ? { seller } : {}),
});
