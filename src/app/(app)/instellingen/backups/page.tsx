import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx } from '@/lib/session';
import { BackupStatus } from '../backup-status';

export const metadata: Metadata = { title: 'Backups' };

export default async function BackupsPage() {
  await requireSessionCtx();
  return (
    <div className="max-w-4xl">
      <PageHeader title="Backups" />
      {process.env.BACKUP_DIR ? <BackupStatus /> : <p className="border-t border-rule pt-4 text-sm text-muted-foreground">Voor deze installatie is geen backupmap ingesteld.</p>}
    </div>
  );
}
