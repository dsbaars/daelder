/**
 * Imported documents (PLAN.md 5.4 is_imported) come from an auditfile or belong to an opening balance. They have no lines
 * and no PDF of ours. Only those of an opening balance can have a file: the original UBL.
 */
export function isImportedInvoice(inv: { isImported: boolean }): boolean {
  return inv.isImported;
}

export function isImportedPurchase(doc: { isImported: boolean }): boolean {
  return doc.isImported;
}
