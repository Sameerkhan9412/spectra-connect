import { listTenants } from '@spectra/core';
import Link from 'next/link';
import { Badge, Card, Field } from '@/components/ui';
import { inr } from '@/lib/money';
import { adminRead, when } from '../data';

/** ADMIN-002: organizations with operational metadata only (no customer content). */
export default async function TenantsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string }>;
}) {
  const sp = await searchParams;
  const q = typeof sp.q === 'string' ? sp.q.slice(0, 80) : '';
  const status = ['active', 'suspended'].includes(sp.status ?? '') ? sp.status : undefined;
  const rows = await adminRead((rt) =>
    listTenants(rt.admin, { ...(q ? { search: q } : {}), ...(status ? { status } : {}) }),
  );
  return (
    <>
      <h1 className="text-2xl font-semibold">Organizations</h1>
      <form className="flex flex-wrap items-end gap-3" role="search">
        <div className="w-64">
          <Field id="q" name="q" label="Search by name" defaultValue={q} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="status" className="block text-sm font-medium">
            Status
          </label>
          <select
            id="status"
            name="status"
            defaultValue={status ?? ''}
            className="rounded-lg border border-border bg-surface px-3 py-2.5 text-sm"
          >
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
          </select>
        </div>
        <button
          type="submit"
          className="rounded-lg border border-border px-3 py-2.5 text-sm font-semibold"
        >
          Search
        </button>
      </form>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-1 pr-3">Organization</th>
                <th className="py-1 pr-3">Status</th>
                <th className="py-1 pr-3">Plan</th>
                <th className="py-1 pr-3">Available</th>
                <th className="py-1 pr-3">Owed</th>
                <th className="py-1 pr-3">Members</th>
                <th className="py-1 pr-3">Sent (30 days)</th>
                <th className="py-1">Created</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id} className="border-t border-border">
                  <td className="py-1 pr-3">
                    <Link href={`/admin/tenants/${t.id}`} className="text-brand underline">
                      {t.name}
                    </Link>
                  </td>
                  <td className="py-1 pr-3">
                    <Badge tone={t.status === 'active' ? 'success' : 'danger'}>{t.status}</Badge>
                  </td>
                  <td className="py-1 pr-3">
                    {t.subscription
                      ? `${t.subscription.planCode} (${t.subscription.status})`
                      : 'None'}
                  </td>
                  <td className="py-1 pr-3">{t.wallet ? inr(t.wallet.availablePaise) : '—'}</td>
                  <td className="py-1 pr-3">{t.wallet ? inr(t.wallet.outstandingPaise) : '—'}</td>
                  <td className="py-1 pr-3">{t.members}</td>
                  <td className="py-1 pr-3">{t.sent30d}</td>
                  <td className="py-1">{when(t.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && (
          <p className="text-sm text-muted-foreground">No organizations found.</p>
        )}
      </Card>
    </>
  );
}
