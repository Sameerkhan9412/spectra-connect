import { decide, listCampaigns, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Badge, Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { CAMPAIGN_LABEL } from './labels';
import { NewCampaignForm } from './new-campaign-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Campaigns' };

/** UX 5.7 list (CAM-*). */
export default async function CampaignsPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'campaigns.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const rows = await runWithContext(r.ctx, () => listCampaigns(rt.campaigns));
  const canEdit = decide(role, 'campaigns.edit').kind !== 'deny';
  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Campaigns</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Send an approved template to many contacts. The full cost is reserved before sending.
        </p>
      </div>
      {canEdit && (
        <Card className="p-5">
          <NewCampaignForm />
        </Card>
      )}
      <Card className="p-0">
        {rows.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">No campaigns yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {rows.map((c) => {
              const st = CAMPAIGN_LABEL[c.status] ?? { label: c.status, tone: 'neutral' as const };
              return (
                <li
                  key={c.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-3"
                >
                  <div>
                    <Link
                      href={`/app/campaigns/${c.id}`}
                      className="font-semibold text-brand hover:underline"
                    >
                      {c.name}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {c.startedAt
                        ? `Started ${new Date(c.startedAt).toLocaleString('en-IN')}`
                        : c.scheduledAt
                          ? `Starts ${new Date(c.scheduledAt).toLocaleString('en-IN')}`
                          : `Updated ${new Date(c.updatedAt).toLocaleString('en-IN')}`}
                    </p>
                  </div>
                  <Badge tone={c.preparing ? 'info' : st.tone}>
                    {c.preparing ? 'Preparing' : st.label}
                  </Badge>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
