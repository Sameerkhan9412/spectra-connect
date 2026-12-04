import { decide, runWithContext, unreadNotificationCount, type Action } from '@spectra/core';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import {
  BellIcon,
  BrandMark,
  ChartIcon,
  ContactsIcon,
  ImageIcon,
  InboxIcon,
  MegaphoneIcon,
  PhoneIcon,
  TemplateIcon,
  WalletIcon,
} from '@/components/icons';
import { ROLE_LABELS } from '@/components/ui';
import { serverConfig } from '@/lib/server-config';
import { myOrganizations, switchOrganizationAction } from '@/server/actions';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { SignOutButton } from './sign-out-button';

export const dynamic = 'force-dynamic';

/** Sidebar derived from the permission matrix (UX_SPEC §3.2); the server enforces access. */
const NAV: {
  href: string;
  label: string;
  action: Action;
  icon: typeof InboxIcon;
  soon?: boolean;
  /** Roles whose conditional access does not cover this page. */
  hideFor?: string[];
}[] = [
  { href: '/app', label: 'Overview', action: 'org.view', icon: ChartIcon },
  { href: '/app/inbox', label: 'Inbox', action: 'inbox.view', icon: InboxIcon },
  {
    href: '/app/contacts',
    label: 'Contacts',
    action: 'contacts.view',
    icon: ContactsIcon,
  },
  {
    href: '/app/templates',
    label: 'Templates',
    action: 'templates.view',
    icon: TemplateIcon,
  },
  { href: '/app/media', label: 'Media', action: 'media.view', icon: ImageIcon },
  {
    href: '/app/campaigns',
    label: 'Campaigns',
    action: 'campaigns.view',
    icon: MegaphoneIcon,
  },
  {
    href: '/app/reports',
    label: 'Reports',
    action: 'reports.view',
    icon: ChartIcon,
    hideFor: ['support_agent'],
  },
  {
    href: '/app/billing',
    label: 'Billing',
    action: 'wallet.view_balance',
    icon: WalletIcon,
  },
  {
    href: '/app/settings/whatsapp',
    label: 'WhatsApp',
    action: 'whatsapp.view',
    icon: PhoneIcon,
  },
  { href: '/app/settings/team', label: 'Team', action: 'members.view', icon: ContactsIcon },
];

export default async function AppLayout({ children }: { children: ReactNode }) {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') redirect('/login?next=/app');
  if (r.kind === 'no-organization') redirect('/onboarding');
  if (r.kind === 'mfa-required') redirect('/mfa/setup');
  const role = r.ctx.tenant!.role;
  const orgs = await myOrganizations();
  const activeOrgId = r.ctx.tenant!.organizationId.toString();
  const active = orgs.find((o) => o.id === activeOrgId);
  const brand = serverConfig().BRAND_NAME;
  const rt = await getRuntime();
  const unread = await runWithContext(r.ctx, () => unreadNotificationCount(rt.notify));
  const nav = NAV.filter(
    (n) => decide(role, n.action).kind !== 'deny' && !n.hideFor?.includes(role),
  );

  return (
    <div className="flex min-h-screen flex-col">
      <header className="bg-header text-header-foreground">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 font-semibold">
              <span className="grid size-8 place-items-center rounded-lg bg-brand text-brand-foreground">
                <BrandMark />
              </span>
              <span className="hidden sm:inline">{brand}</span>
            </span>
            <form action={switchOrganizationAction} className="flex items-center gap-2">
              <label htmlFor="org-switcher" className="sr-only">
                Organization
              </label>
              <select
                id="org-switcher"
                name="organizationId"
                defaultValue={activeOrgId}
                className="max-w-48 rounded-md border border-white/20 bg-white/10 px-2 py-1.5 text-sm text-header-foreground [&>option]:text-black"
              >
                {orgs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
              {orgs.length > 1 && (
                <button
                  type="submit"
                  className="rounded-md bg-white/10 px-2 py-1.5 text-xs font-semibold"
                >
                  Switch
                </button>
              )}
            </form>
          </div>
          <div className="flex items-center gap-3 text-sm">
            <span className="hidden text-header-muted md:inline">
              {r.session.name} · {ROLE_LABELS[role]}
            </span>
            <a
              href="/app/notifications"
              aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
              className="relative flex items-center rounded-md px-2 py-1.5 text-header-muted hover:text-header-foreground"
            >
              <BellIcon />
              {unread > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-brand px-1 text-center text-[10px] font-bold text-brand-foreground"
                >
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </a>
            <a
              href="/account/security"
              className="rounded-md px-2 py-1.5 text-header-muted hover:text-header-foreground"
            >
              Account
            </a>
            <SignOutButton />
          </div>
        </div>
      </header>
      {r.organizationStatus === 'suspended' && (
        <div role="alert" className="bg-danger-soft px-4 py-2 text-sm text-danger">
          This organization is suspended. Sending is disabled; billing pages remain available.
        </div>
      )}
      <div className="flex flex-1 flex-col md:flex-row">
        <nav
          aria-label="Main"
          className="border-b border-border bg-surface md:w-56 md:border-r md:border-b-0"
        >
          <ul className="flex gap-1 overflow-x-auto p-2 md:flex-col">
            {nav.map(({ href, label, icon: Icon, soon }) => (
              <li key={href}>
                {soon ? (
                  <span
                    className="flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm text-muted-foreground"
                    aria-disabled="true"
                  >
                    <Icon /> {label} <span className="text-[11px]">(soon)</span>
                  </span>
                ) : (
                  <a
                    href={href}
                    className="flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium hover:bg-brand-soft hover:text-brand-soft-foreground"
                  >
                    <Icon /> {label}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </nav>
        <main id="main" className="flex-1 bg-background p-4 md:p-8">
          <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {active?.name}
          </p>
          {children}
        </main>
      </div>
    </div>
  );
}
