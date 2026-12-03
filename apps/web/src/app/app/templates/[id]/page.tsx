import { decide, getTemplate, runWithContext } from '@spectra/core';
import { META_TEMPLATE_LIMITS } from '@spectra/whatsapp';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { TemplatePreview } from '@/components/template-preview';
import { Alert, Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { TemplateStatusBadge } from '../status';
import { TemplateActions } from '../template-actions';
import { TemplateEditor } from '../template-editor';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Template' };

export default async function TemplatePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ saved?: string; edit?: string }>;
}) {
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'templates.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const t = await runWithContext(r.ctx, () => getTemplate(rt.whatsapp, id)).catch(() => null);
  if (!t) notFound();
  const canManage = decide(role, 'templates.manage').kind === 'allow';
  const editable = canManage && !t.readOnly && (t.status === 'draft' || t.status === 'rejected');

  return (
    <div className="space-y-6">
      <div>
        <Link href="/app/templates" className="text-sm text-brand hover:underline">
          ← Templates
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold">{t.name}</h1>
          <TemplateStatusBadge status={t.status} />
        </div>
        <p className="mt-1 text-sm capitalize text-muted-foreground">
          {t.category} · {t.language}
          {t.readOnly ? ' · imported from WhatsApp (read-only)' : ''}
        </p>
      </div>
      {sp.saved && <Alert tone="success">Draft saved.</Alert>}
      {t.status === 'rejected' && (
        <Alert tone="danger">
          WhatsApp rejected this template{t.rejectionReason ? ` (${t.rejectionReason})` : ''}. Edit
          it and submit again.
        </Alert>
      )}
      {t.providerCategory && t.providerCategory !== t.category && (
        <Alert tone="warning">
          WhatsApp now treats this template as <strong>{t.providerCategory}</strong>. Consent checks
          and prices follow the new category.
        </Alert>
      )}
      {editable && sp.edit ? (
        <TemplateEditor templateId={t.id} initial={t.definition} limits={META_TEMPLATE_LIMITS} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
          <Card>
            <h2 className="font-semibold">Details</h2>
            <dl className="mt-3 space-y-2 text-sm">
              <div>
                <dt className="text-muted-foreground">Message</dt>
                <dd className="whitespace-pre-wrap">{t.definition.body || '—'}</dd>
              </div>
              {t.definition.footer && (
                <div>
                  <dt className="text-muted-foreground">Footer</dt>
                  <dd>{t.definition.footer}</dd>
                </div>
              )}
            </dl>
            {canManage && !t.readOnly && (
              <TemplateActions
                templateId={t.id}
                status={t.status}
                canEdit={editable}
                canSubmit={editable}
              />
            )}
          </Card>
          <div className="space-y-2">
            <h2 className="text-sm font-semibold">Preview</h2>
            <TemplatePreview def={t.definition} />
          </div>
        </div>
      )}
    </div>
  );
}
