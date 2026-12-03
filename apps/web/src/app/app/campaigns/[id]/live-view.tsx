'use client';

import type { CampaignView } from '@spectra/core';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert, Badge, Button, Card } from '@/components/ui';
import { inr } from '@/lib/money';
import { campaignViewAction, controlAction } from '@/server/campaign-actions';
import { CAMPAIGN_LABEL, EXCLUSION_LABEL, PAUSE_REASON } from '../labels';

const FINAL = ['financially_closed', 'failed_insufficient_funds', 'failed_missed'];
const STATES: { key: keyof CampaignView['report']['states']; label: string }[] = [
  { key: 'excluded', label: 'Excluded' },
  { key: 'queued', label: 'Queued' },
  { key: 'submitted', label: 'Accepted by WhatsApp' },
  { key: 'sent', label: 'Sent' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'read', label: 'Read' },
  { key: 'failed', label: 'Failed' },
  { key: 'unknown', label: 'Outcome unknown' },
  { key: 'notConfirmed', label: 'Not confirmed' },
];

/** UX 5.7 / W4: live counters (updated every 5 s), money panel, pause/resume/cancel. */
export function LiveView({ initial }: { initial: CampaignView }) {
  const [v, setV] = useState(initial);
  const [updated, setUpdated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const live = !FINAL.includes(v.status) || v.preparing;

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => {
      void campaignViewAction(initial.id).then((r) => {
        if (r.ok) {
          setV(r.value);
          setUpdated(new Date().toLocaleTimeString('en-IN'));
        }
      });
    }, 5000); // CAM-007: at least every 5 s
    return () => clearInterval(t);
  }, [live, initial.id]);

  async function control(op: 'pause' | 'resume' | 'cancel') {
    setBusy(true);
    setError(null);
    const r = await controlAction(initial.id, op);
    setBusy(false);
    setConfirmCancel(false);
    if (!r.ok) setError(r.message);
    const fresh = await campaignViewAction(initial.id);
    if (fresh.ok) setV(fresh.value);
  }

  const st = v.preparing
    ? { label: 'Preparing', tone: 'info' as const }
    : (CAMPAIGN_LABEL[v.status] ?? { label: v.status, tone: 'neutral' as const });
  const rep = v.report;
  const processed = rep.snapshot - rep.states.queued;
  const pct = rep.snapshot ? Math.round((processed / rep.snapshot) * 100) : 0;
  const awaiting = rep.money?.openLines ?? 0;

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">
            <Link href="/app/campaigns" className="hover:underline">
              Campaigns
            </Link>{' '}
            / {v.name}
          </p>
          <h1 className="text-2xl font-bold">{v.name}</h1>
          <p className="text-sm text-muted-foreground">
            {v.startedAt ? `Started ${new Date(v.startedAt).toLocaleString('en-IN')}` : ''}
            {v.templateName ? ` · Template: ${v.templateName} (${v.templateCategory ?? ''})` : ''}
            {v.numberLabel ? ` · ${v.numberLabel}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={st.tone}>{st.label}</Badge>
          {v.can.edit && v.status === 'running' && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void control('pause')}
            >
              Pause
            </Button>
          )}
          {v.can.launch && v.status === 'paused' && (
            <Button size="sm" disabled={busy} onClick={() => void control('resume')}>
              Resume
            </Button>
          )}
          {v.can.edit && ['running', 'paused', 'scheduled'].includes(v.status) && (
            <Button
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmCancel(true)}
            >
              Cancel…
            </Button>
          )}
        </div>
      </div>
      {confirmCancel && (
        <div
          role="alertdialog"
          aria-labelledby="cancel-title"
          className="space-y-3 rounded-xl border border-danger p-4"
        >
          <p id="cancel-title" className="text-sm font-medium">
            Cancel this campaign? Messages not yet sent are not sent and their reservation is
            returned. Messages that are sent cannot be recalled.
          </p>
          <div className="flex gap-2">
            <Button variant="danger" onClick={() => void control('cancel')} disabled={busy}>
              Cancel campaign
            </Button>
            <Button variant="secondary" onClick={() => setConfirmCancel(false)}>
              Keep it
            </Button>
          </div>
        </div>
      )}
      {v.status === 'paused' && v.pauseReason && (
        <Alert tone="warning">{PAUSE_REASON[v.pauseReason] ?? `Paused: ${v.pauseReason}`}</Alert>
      )}
      {v.repricing && <Alert tone="info">Re-pricing the remaining messages…</Alert>}
      {v.lastLaunchError && <Alert tone="danger">{v.lastLaunchError.message}</Alert>}
      {(v.status === 'completed' || v.status === 'cancelled') && awaiting > 0 && (
        <Alert tone="info">
          Settling charges ({awaiting} messages awaiting delivery confirmation).
        </Alert>
      )}
      {error && <Alert tone="danger">{error}</Alert>}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span>
            {processed} of {rep.snapshot} processed
          </span>
          {live && (
            <span className="text-muted-foreground" aria-live="off">
              {updated ? `Updated ${updated}` : 'Updates every few seconds'}
            </span>
          )}
        </div>
        <div
          className="mt-2 h-2 rounded-full bg-surface-muted"
          role="progressbar"
          aria-label="Progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div className="h-2 rounded-full bg-brand" style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-4 text-xs text-muted-foreground">
          Current state of each recipient (adds up to {rep.snapshot}):
        </p>
        <dl
          className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-5"
          data-testid="campaign-counters"
        >
          {STATES.map((s) => (
            <div key={s.key} className="rounded-lg bg-surface-muted p-3">
              <dt className="text-xs text-muted-foreground">{s.label}</dt>
              <dd
                className="mt-1 text-lg font-semibold tabular-nums"
                data-testid={`count-${s.key}`}
              >
                {rep.states[s.key]}
              </dd>
            </div>
          ))}
        </dl>
      </Card>

      {rep.money && (
        <Card>
          <h2 className="font-semibold">Money</h2>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">Reserved at launch</dt>
              <dd className="font-semibold tabular-nums">{inr(rep.money.reservedPaise)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Charged so far</dt>
              <dd className="font-semibold tabular-nums" data-testid="charged">
                {inr(rep.money.chargedPaise)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Returned</dt>
              <dd className="font-semibold tabular-nums">{inr(rep.money.returnedPaise)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Still held</dt>
              <dd className="font-semibold tabular-nums">{inr(rep.money.heldPaise)}</dd>
            </div>
          </dl>
        </Card>
      )}

      {(Object.keys(rep.excludedByReason).length > 0 ||
        Object.keys(rep.failuresByCode).length > 0) && (
        <Card>
          <h2 className="font-semibold">Why some messages were not delivered</h2>
          <ul className="mt-2 space-y-1 text-sm">
            {Object.entries(rep.excludedByReason).map(([k, n]) => (
              <li key={k} className="flex justify-between">
                <span>{EXCLUSION_LABEL[k] ?? k}</span>
                <span className="tabular-nums">{n}</span>
              </li>
            ))}
            {Object.entries(rep.failuresByCode).map(([k, n]) => (
              <li key={k} className="flex justify-between">
                <span>Failed at WhatsApp (code {k})</span>
                <span className="tabular-nums">{n}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
