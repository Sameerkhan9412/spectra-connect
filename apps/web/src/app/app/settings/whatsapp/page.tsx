import { decide, listNumbers, runWithContext } from '@spectra/core';
import { redirect } from 'next/navigation';
import { Alert, Badge, Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { ConnectMockButton, NumberActions } from './whatsapp-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'WhatsApp' };

const QUALITY_TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  GREEN: 'success',
  YELLOW: 'warning',
  RED: 'danger',
};

/** WA-009: connection, health and limits; connect/disconnect for owners and admins. */
export default async function WhatsAppSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ disconnected?: string }>;
}) {
  const sp = await searchParams;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'whatsapp.view').kind === 'deny') redirect('/app');
  const rt = await getRuntime();
  const numbers = await runWithContext(r.ctx, () => listNumbers(rt.whatsapp));
  const canManage = decide(role, 'whatsapp.manage').kind === 'allow';
  const mock = rt.config.WHATSAPP_PROVIDER === 'mock';

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">WhatsApp</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          The number your business sends from, and its health as reported by WhatsApp.
        </p>
      </div>
      {sp.disconnected && (
        <Alert tone="success">Number disconnected. Message history is kept.</Alert>
      )}
      {mock && (
        <Alert tone="info">
          Test mode: a simulated provider is in use. No real WhatsApp messages can be sent.
        </Alert>
      )}
      {numbers.length === 0 ? (
        <Card>
          <h2 className="font-semibold">No number connected</h2>
          {mock ? (
            <p className="mt-1 text-sm text-muted-foreground">
              Connect a simulated test number to try templates and incoming messages safely.
            </p>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">
              Connecting a real WhatsApp Business number is not available yet.
            </p>
          )}
          {canManage && mock && (
            <div className="mt-4">
              <ConnectMockButton />
            </div>
          )}
          {!canManage && (
            <p className="mt-3 text-sm text-muted-foreground">
              Ask an owner or admin to connect one.
            </p>
          )}
        </Card>
      ) : (
        numbers.map((n) => (
          <Card key={n.id}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">{n.displayPhone}</h2>
                <p className="text-sm text-muted-foreground">{n.verifiedName ?? 'Name pending'}</p>
              </div>
              <Badge tone={n.status === 'connected' ? 'success' : 'danger'}>
                {n.status === 'connected' ? 'Can send' : 'Sending restricted'}
              </Badge>
            </div>
            <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <div className="rounded-lg bg-surface-muted p-3">
                <dt className="text-xs text-muted-foreground">Quality</dt>
                <dd className="mt-1">
                  <Badge tone={QUALITY_TONE[n.qualityRating ?? ''] ?? 'neutral'}>
                    {n.qualityRating ?? 'Unknown'}
                  </Badge>
                </dd>
              </div>
              <div className="rounded-lg bg-surface-muted p-3">
                <dt className="text-xs text-muted-foreground">Status at WhatsApp</dt>
                <dd className="mt-1 font-medium">{n.providerStatus ?? 'Unknown'}</dd>
              </div>
              <div className="rounded-lg bg-surface-muted p-3">
                <dt className="text-xs text-muted-foreground">Messaging limit</dt>
                <dd className="mt-1 font-medium">{n.messagingLimit ?? 'Unknown'}</dd>
              </div>
              <div className="rounded-lg bg-surface-muted p-3">
                <dt className="text-xs text-muted-foreground">Throughput</dt>
                <dd className="mt-1 font-medium">{n.throughputLimitMps} msg/s</dd>
              </div>
            </dl>
            <p className="mt-3 text-xs text-muted-foreground">
              {n.healthSyncedAt
                ? `Last checked ${n.healthSyncedAt.toLocaleString()}`
                : 'Not checked yet'}
              {n.lastProviderEvent ? ` · last event: ${n.lastProviderEvent}` : ''} · Number ID:{' '}
              <span data-testid="phone-number-id">{n.phoneNumberId}</span>
            </p>
            {canManage && <NumberActions numberId={n.id} />}
          </Card>
        ))
      )}
    </div>
  );
}
