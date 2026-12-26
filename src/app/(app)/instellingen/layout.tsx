import { SettingsMenu } from './settings-menu';

export default function InstellingenLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SettingsMenu hidden={process.env.BACKUP_DIR ? [] : ['/instellingen/backups']} />
      {children}
    </>
  );
}
