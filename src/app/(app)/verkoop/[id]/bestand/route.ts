import { contentDisposition } from '@/lib/content-disposition';
import { requireSessionCtx } from '@/lib/session';
import { ServiceError } from '@/services/context';
import { readDocument } from '@/services/documents';
import { getSalesInvoice } from '@/services/sales-invoices';

export const dynamic = 'force-dynamic';

/** The UBL file an open invoice of the opening balance came from. XML from someone else: only as a download. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  const ctx = await requireSessionCtx();
  try {
    const { sourceDocumentId } = await getSalesInvoice(ctx, id);
    if (!sourceDocumentId) return new Response('Geen bestand', { status: 404 });
    const { meta, bytes } = await readDocument(ctx, sourceDocumentId);
    return new Response(Buffer.from(bytes), {
      headers: {
        'content-type': meta.mimeType,
        'content-disposition': contentDisposition('attachment', meta.originalFilename),
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (e) {
    if (e instanceof ServiceError) return new Response(e.message, { status: e.code === 'not_found' ? 404 : 400 });
    throw e;
  }
}
