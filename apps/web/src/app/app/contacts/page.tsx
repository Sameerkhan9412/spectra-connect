import { decide, listContacts, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ConsentBadges } from '@/components/consent';
import { Alert, Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { NewContactForm } from './new-contact-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Contacts' };

type Search = { q?: string; scope?: string; status?: string; cursor?: string; erased?: string };

/** UX_SPEC §5.5 contacts list (CRM-001, CRM-015). */
export default async function ContactsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'contacts.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const scope = ['marketing', 'utility', 'authentication'].includes(sp.scope ?? '')
    ? sp.scope
    : undefined;
  const status = ['opted_in', 'opted_out', 'unknown'].includes(sp.status ?? '')
    ? sp.status
    : undefined;
  const result = await runWithContext(r.ctx, () =>
    listContacts(rt.contacts, {
      ...(sp.q ? { q: sp.q.slice(0, 100) } : {}),
      ...(scope && status ? { consentScope: scope, consentStatus: status } : {}),
      ...(sp.cursor ? { cursor: sp.cursor } : {}),
      limit: 50,
    }),
  ).catch(() => ({ items: [], nextCursor: null }));
  const canEdit = decide(role, 'contacts.edit').kind === 'allow';
  const canImport = decide(role, 'contacts.import').kind === 'allow';
  const canExport = decide(role, 'contacts.export').kind !== 'deny';
  const nextHref = result.nextCursor
    ? `/app/contacts?${new URLSearchParams({ ...(sp.q ? { q: sp.q } : {}), ...(scope && status ? { scope, status } : {}), cursor: result.nextCursor }).toString()}`
    : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Contacts</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            People you can message. Consent is tracked per message type.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          {canImport && (
            <Link
              className="rounded-lg bg-brand px-4 py-2 font-semibold text-brand-foreground hover:bg-brand-hover"
              href="/app/contacts/import"
            >
              Import CSV
            </Link>
          )}
          {canExport && (
            // File download, not page navigation, so a plain anchor is intended.
            // eslint-disable-next-line @next/next/no-html-link-for-pages
            <a
              className="rounded-lg border border-border bg-surface px-4 py-2 font-semibold hover:bg-surface-muted"
              href="/app/contacts/export"
            >
              Export CSV
            </a>
          )}
          {canEdit && (
            <Link
              className="rounded-lg border border-border bg-surface px-4 py-2 font-semibold hover:bg-surface-muted"
              href="/app/contacts/organize"
            >
              Groups and fields
            </Link>
          )}
        </div>
      </div>

      {sp.erased && (
        <Alert tone="success">
          The contact was erased. Their number stays on the do-not-message list.
        </Alert>
      )}
      {canEdit && (
        <Card>
          <NewContactForm />
        </Card>
      )}

      <form method="get" className="flex flex-wrap items-end gap-2" role="search">
        <div className="min-w-56 flex-1">
          <label htmlFor="q" className="mb-1 block text-sm font-medium">
            Search
          </label>
          <input
            id="q"
            name="q"
            defaultValue={sp.q ?? ''}
            placeholder="Phone number or name"
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label htmlFor="scope" className="mb-1 block text-sm font-medium">
            Consent type
          </label>
          <select
            id="scope"
            name="scope"
            defaultValue={scope ?? ''}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-sm"
          >
            <option value="">Any</option>
            <option value="marketing">Marketing</option>
            <option value="utility">Utility</option>
            <option value="authentication">Authentication</option>
          </select>
        </div>
        <div>
          <label htmlFor="status" className="mb-1 block text-sm font-medium">
            Status
          </label>
          <select
            id="status"
            name="status"
            defaultValue={status ?? ''}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-sm"
          >
            <option value="">Any</option>
            <option value="opted_in">Opted in</option>
            <option value="opted_out">Opted out</option>
            <option value="unknown">Unknown</option>
          </select>
        </div>
        <button
          type="submit"
          className="rounded-lg border border-border bg-surface px-4 py-2 text-sm font-semibold hover:bg-surface-muted"
        >
          Apply
        </button>
      </form>

      <Card className="!p-0">
        {result.items.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">
            {sp.q || scope
              ? 'No contacts match these filters.'
              : 'No contacts yet. Add one above or import a CSV file.'}
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Contacts</caption>
            <thead className="border-b border-border bg-surface-muted text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Contact
                </th>
                <th scope="col" className="hidden px-4 py-3 md:table-cell">
                  Tags
                </th>
                <th scope="col" className="px-4 py-3">
                  Consent
                </th>
              </tr>
            </thead>
            <tbody>
              {result.items.map((c) => (
                <tr key={c.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3">
                    <Link
                      href={`/app/contacts/${c.id}`}
                      className="font-medium text-brand hover:underline"
                    >
                      {c.name || c.phone}
                    </Link>
                    <p className="text-xs text-muted-foreground">{c.phone}</p>
                  </td>
                  <td className="hidden px-4 py-3 text-xs text-muted-foreground md:table-cell">
                    {c.tags.join(', ')}
                  </td>
                  <td className="px-4 py-3">
                    <ConsentBadges consent={c.consent} compact />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {nextHref && (
        <Link
          href={nextHref}
          className="inline-block rounded-lg border border-border bg-surface px-4 py-2 text-sm font-semibold"
        >
          Load more
        </Link>
      )}
    </div>
  );
}
