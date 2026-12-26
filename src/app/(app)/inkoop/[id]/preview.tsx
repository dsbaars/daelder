import { Button } from '@/components/ui/button';

export function Preview({ src, mimeType, filename }: { src: string; mimeType: string; filename: string }) {
  // The UBL file of an invoice from an opening balance: nothing a browser shows, and not ours to render.
  if (mimeType === 'application/xml') {
    return (
      <div className="flex flex-col items-start gap-3 border-t border-rule pt-4 text-sm" data-testid="document-preview">
        <p>De originele factuur is een UBL-bestand: <span className="break-all">{filename}</span></p>
        <Button variant="outline" nativeButton={false} render={<a href={src} />}>Originele factuur (UBL) downloaden</Button>
      </div>
    );
  }
  return (
    <div className="flex h-[50vh] min-h-72 flex-col overflow-hidden border bg-muted @4xl/main:sticky @4xl/main:top-4 @4xl/main:h-[calc(100vh-6rem)]" data-testid="document-preview">
      {mimeType === 'application/pdf' ? (
        <iframe src={src} title={`Voorbeeld van ${filename}`} className="size-full" />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- a private, signed-in only file; next/image cannot optimize it
        <img src={src} alt={`Voorbeeld van ${filename}`} className="size-full object-contain" />
      )}
    </div>
  );
}
