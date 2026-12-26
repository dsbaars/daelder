'use server';

import { revalidatePath } from 'next/cache';
import { type ActionResult, runAction } from '@/lib/action';
import { requireActionCtx } from '@/lib/session';
import { ServiceError } from '@/services/context';
import {
  MAX_UBL_FILES,
  MAX_UBL_UPLOAD_BYTES,
  type OpeningBalanceInput,
  type OpeningBalancePreview,
  type OpeningBalanceResult,
  type OpeningInvoiceSide,
  type UploadedInvoice,
  confirmOpeningBalance,
  previewOpeningBalance,
  uploadOpeningInvoices,
} from '@/services/opening-balance';

export async function uploadInvoices(side: OpeningInvoiceSide, formData: FormData): Promise<ActionResult<UploadedInvoice[]>> {
  const ctx = await requireActionCtx();
  const files = formData.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
  return runAction(async () => {
    if (files.length === 0) throw new ServiceError('validation', 'Kies een of meer UBL-bestanden (.xml) of een zip.');
    if (files.length > MAX_UBL_FILES) throw new ServiceError('validation', `Kies hoogstens ${MAX_UBL_FILES} bestanden tegelijk.`);
    if (files.reduce((a, f) => a + f.size, 0) > MAX_UBL_UPLOAD_BYTES) throw new ServiceError('validation', 'De bestanden zijn samen groter dan 20 MB. Upload ze in delen.');
    const read = await Promise.all(files.map(async (f) => ({ filename: (f.name || 'factuur.xml').slice(-255), bytes: new Uint8Array(await f.arrayBuffer()) })));
    return (await uploadOpeningInvoices(ctx, { side, files: read })).files;
  });
}

export async function checkOpeningBalance(input: OpeningBalanceInput): Promise<ActionResult<OpeningBalancePreview>> {
  const ctx = await requireActionCtx();
  return runAction(() => previewOpeningBalance(ctx, input));
}

export async function bookOpeningBalance(input: OpeningBalanceInput & { idempotencyKey: string }): Promise<ActionResult<OpeningBalanceResult>> {
  const ctx = await requireActionCtx();
  const r = await runAction(() => confirmOpeningBalance(ctx, input));
  if (r.ok) revalidatePath('/', 'layout');
  return r;
}
