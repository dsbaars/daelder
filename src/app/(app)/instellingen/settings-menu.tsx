'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { SETTINGS_SECTIONS, settingsSection } from '@/lib/nav';

/** The sections of the settings. `hidden` are the sections this installation does not have. */
export function SettingsMenu({ hidden = [] }: { hidden?: readonly string[] }) {
  const pathname = usePathname();
  const active = settingsSection(pathname);
  return (
    <nav aria-label="Instellingen" className="mb-6 max-w-4xl border-b border-rule">
      <ul className="-mb-px flex flex-wrap gap-x-6">
        {SETTINGS_SECTIONS.filter((s) => !hidden.includes(s.href)).map((s) => (
          <li key={s.href}>
            <Link
              href={s.href}
              // On a page inside a section, the section is the current part of the menu but not the page itself.
              aria-current={s.href === pathname ? 'page' : s.href === active ? 'true' : undefined}
              className={`flex min-h-11 items-center border-b-2 outline-hidden ring-ring hover:text-foreground focus-visible:ring-2 md:min-h-9 ${s.href === active ? 'border-foreground font-bold text-foreground' : 'border-transparent text-muted-foreground'}`}
            >
              {s.title}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
