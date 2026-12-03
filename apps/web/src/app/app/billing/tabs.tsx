import Link from 'next/link';

const TABS = [
  { href: '/app/billing', label: 'Wallet' },
  { href: '/app/billing/ledger', label: 'Ledger', key: 'viewLedger' },
  { href: '/app/billing/payments', label: 'Payments', key: 'viewLedger' },
  { href: '/app/billing/subscription', label: 'Subscription', key: 'viewSubscription' },
] as const;

/** Billing sub-navigation; tabs the role cannot open are not shown (UX 5.9 role gating). */
export function BillingTabs({
  current,
  can,
}: {
  current: string;
  can: { viewLedger: boolean; viewSubscription: boolean };
}) {
  return (
    <nav aria-label="Billing" className="flex flex-wrap gap-1 border-b border-border">
      {TABS.filter((t) => !('key' in t) || can[t.key]).map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.href === current ? 'page' : undefined}
          className={
            t.href === current
              ? '-mb-px border-b-2 border-brand px-3 py-2 text-sm font-semibold text-foreground'
              : 'px-3 py-2 text-sm text-muted-foreground hover:text-foreground'
          }
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
