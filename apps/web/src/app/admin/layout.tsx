import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { ShieldIcon } from '@/components/icons';
import { Alert } from '@/components/ui';
import { serverConfig } from '@/lib/server-config';
import { getAdminContext } from '@/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Platform admin', robots: { index: false, follow: false } };

const NAV = [
  { href: '/admin', label: 'Operations' },
  { href: '/admin/tenants', label: 'Organizations' },
  { href: '/admin/billing', label: 'Refunds & adjustments' },
  { href: '/admin/cases', label: 'Cases' },
  { href: '/admin/recovery', label: 'Account recovery' },
  { href: '/admin/pricing', label: 'Pricing' },
  { href: '/admin/flags', label: 'Plans & flags' },
  { href: '/admin/audit', label: 'Audit log' },
];

/**
 * Platform admin area (ADMIN-001): a separate route group with its own authorization. Anyone who
 * is not an active platform admin gets a 404, so the area is invisible to tenant users.
 */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const r = await getAdminContext();
  if (r.kind === 'anonymous') redirect('/login?next=/admin');
  if (r.kind === 'not-admin') notFound();
  const brand = serverConfig().BRAND_NAME;
  return (
    <div className="min-h-screen bg-background text-foreground">
      <a href="#main" className="sr-only focus:not-sr-only">
        Skip to main content
      </a>
      <header className="border-b border-border bg-surface px-4 py-3">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 font-semibold">
            <ShieldIcon /> {brand} · Platform admin
          </p>
          <p className="text-xs text-muted-foreground">
            Sessions end after 30 minutes without activity. No access to customer content without a
            recorded support grant.
          </p>
        </div>
        <nav aria-label="Admin" className="mx-auto mt-2 max-w-6xl">
          <ul className="flex flex-wrap gap-3 text-sm">
            {NAV.map((n) => (
              <li key={n.href}>
                <Link href={n.href} className="text-brand underline-offset-2 hover:underline">
                  {n.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main id="main" className="mx-auto max-w-6xl space-y-6 px-4 py-6">
        {r.kind === 'mfa-required' ? (
          <Alert tone="warning">
            Platform administrators must use two-factor authentication. Turn it on in{' '}
            <Link href="/account/security" className="underline">
              Account security
            </Link>
            , then return here.
          </Alert>
        ) : (
          children
        )}
      </main>
    </div>
  );
}
