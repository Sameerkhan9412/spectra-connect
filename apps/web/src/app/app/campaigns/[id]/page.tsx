import {
  decide,
  getCampaign,
  listGroups,
  listNumbers,
  listSegments,
  listTemplates,
  runWithContext,
  variableCount,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { notFound, redirect } from 'next/navigation';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { CampaignEditor } from './campaign-editor';
import { LiveView } from './live-view';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Campaign' };

const EDITABLE = ['draft', 'pending_approval', 'approved', 'scheduled'];

/** UX 5.7: wizard while the campaign is editable, live view / report afterwards. */
export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const rt = await getRuntime();
  let view;
  try {
    view = await runWithContext(r.ctx, () => getCampaign(rt.campaigns, id));
  } catch (err) {
    if (err instanceof AppError && (err.code === 'NOT_FOUND' || err.code === 'FORBIDDEN'))
      notFound();
    throw err;
  }
  if (!EDITABLE.includes(view.status) || view.preparing || !view.can.edit) {
    // REPORT-002: CSV export for people allowed to export campaign reports.
    const canExport =
      decide(r.ctx.tenant!.role, 'reports.export').kind === 'allow' && !view.preparing;
    return (
      <>
        {canExport && (
          <p className="mb-3 text-right">
            <a
              href={`/api/campaigns/${view.id}/export`}
              className="rounded-lg border border-border px-3 py-1.5 text-sm font-semibold"
              download
            >
              Download report (CSV)
            </a>
          </p>
        )}
        <LiveView initial={view} />
      </>
    );
  }
  const [numbers, templates, groups, segments] = await runWithContext(r.ctx, () =>
    Promise.all([
      listNumbers(rt.whatsapp),
      listTemplates(rt.whatsapp),
      listGroups(rt.contacts),
      listSegments(rt.contacts),
    ]),
  );
  return (
    <CampaignEditor
      initial={view}
      numbers={numbers
        .filter((n) => n.status === 'connected')
        .map((n) => ({ id: n.id, label: n.displayPhone }))}
      templates={templates
        .filter((t) => t.status === 'approved')
        .map((t) => ({
          id: t.id,
          label: `${t.name} (${t.language}) · ${t.providerCategory ?? t.category}`,
          body: t.definition.body,
          variables: variableCount(t.definition.body),
        }))}
      groups={groups.map((g) => ({ id: g.id, label: `${g.name} (${g.count})` }))}
      segments={segments.map((s) => ({ id: s.id, label: `${s.name} (${s.count})` }))}
    />
  );
}
