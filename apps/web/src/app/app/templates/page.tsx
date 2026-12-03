import { decide, listNumbers, listTemplates, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Alert, Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { TemplateStatusBadge } from './status';
import { SyncTemplatesButton } from './template-actions';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Templates' };

/** Template library (TPL-001…007). */
export default async function TemplatesPage({
  searchParams,
}: {
  searchParams: Promise<{ deleted?: string }>;
}) {
  const sp = await searchParams;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'templates.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const [templates, numbers] = await runWithContext(r.ctx, () =>
    Promise.all([listTemplates(rt.whatsapp), listNumbers(rt.whatsapp)]),
  );
  const canManage = decide(role, 'templates.manage').kind === 'allow';
  const connected = numbers.length > 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Templates</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Pre-approved messages for starting conversations. WhatsApp reviews each one.
          </p>
        </div>
        {canManage && connected && (
          <div className="flex flex-wrap gap-2">
            <SyncTemplatesButton />
            <Link
              href="/app/templates/new"
              className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-brand-foreground hover:bg-brand-hover"
            >
              New template
            </Link>
          </div>
        )}
      </div>
      {sp.deleted && <Alert tone="success">The template was deleted.</Alert>}
      {!connected && (
        <Alert tone="info">
          Connect a WhatsApp number first.{' '}
          <Link href="/app/settings/whatsapp" className="font-semibold underline">
            Go to WhatsApp settings
          </Link>
        </Alert>
      )}
      <Card className="!p-0">
        {templates.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">No templates yet.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Templates</caption>
            <thead className="border-b border-border bg-surface-muted text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Name
                </th>
                <th scope="col" className="hidden px-4 py-3 sm:table-cell">
                  Category
                </th>
                <th scope="col" className="px-4 py-3">
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {templates.map((t) => (
                <tr key={t.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3">
                    <Link
                      href={`/app/templates/${t.id}`}
                      className="font-medium text-brand hover:underline"
                    >
                      {t.name}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {t.language}
                      {t.readOnly ? ' · imported from WhatsApp' : ''}
                    </p>
                  </td>
                  <td className="hidden px-4 py-3 capitalize sm:table-cell">
                    {t.providerCategory && t.providerCategory !== t.category
                      ? `${t.providerCategory} (changed by WhatsApp)`
                      : t.category}
                  </td>
                  <td className="px-4 py-3">
                    <TemplateStatusBadge status={t.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
