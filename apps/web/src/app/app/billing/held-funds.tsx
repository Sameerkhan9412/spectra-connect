import { HELD_STATUS_LABELS, type getHeldFunds } from '@spectra/core';
import Link from 'next/link';
import { Card } from '@/components/ui';
import { inr } from '@/lib/money';

type Held = Awaited<ReturnType<typeof getHeldFunds>>;

/** D-078: amounts held because an outcome is still being confirmed, with what each belongs to. */
export function HeldFunds({ held }: { held: Held }) {
  return (
    <Card>
      <h2 className="font-semibold">Held for reconciliation</h2>
      <p className="mt-1 text-2xl font-bold" data-testid="held-for-reconciliation">
        {inr(held.heldForReconciliationPaise)}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        Part of the reserved and on-hold amounts above whose outcome is still being confirmed.
        Normal sending reservations are not listed here.
      </p>
      {held.items.length > 0 && (
        <ul className="mt-3 divide-y divide-border text-sm" aria-label="Held amounts">
          {held.items.map((i) => (
            <li
              key={`${i.kind}-${i.id ?? 'all'}-${i.status}`}
              className="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <span>
                {i.kind === 'campaign' && i.id ? (
                  <Link className="text-brand underline" href={`/app/campaigns/${i.id}`}>
                    {i.label}
                  </Link>
                ) : (
                  i.label
                )}
                {i.kind === 'campaign' ? ` · ${i.count} message(s)` : ''} ·{' '}
                {HELD_STATUS_LABELS[i.status]} · since{' '}
                {new Date(i.since).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}
              </span>
              <span className="font-medium tabular-nums">{inr(i.amountPaise)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
