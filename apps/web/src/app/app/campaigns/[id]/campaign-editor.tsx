'use client';

import type { CampaignView, Estimate } from '@spectra/core';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Field } from '@/components/ui';
import { inr } from '@/lib/money';
import {
  decideAction,
  estimateAction,
  launchAction,
  saveCampaignAction,
  submitApprovalAction,
} from '@/server/campaign-actions';
import { CAMPAIGN_LABEL, EXCLUSION_LABEL } from '../labels';

type Option = { id: string; label: string };
type TemplateOption = Option & { body: string; variables: number };
type Mapping = CampaignView['variableMapping'][number];

const SOURCES: { value: Mapping['source']; label: string }[] = [
  { value: 'name', label: 'Contact name' },
  { value: 'email', label: 'Contact email' },
  { value: 'phone', label: 'Contact phone' },
  { value: 'custom', label: 'Custom field' },
  { value: 'static', label: 'Fixed text' },
];

const selectCls =
  'w-full rounded-lg border border-border bg-surface px-3 py-2.5 text-base text-foreground md:text-sm';

/** CAM-001/002/003/004/011/015: draft editor with autosave, review & cost, launch or schedule. */
export function CampaignEditor({
  initial,
  numbers,
  templates,
  groups,
  segments,
}: {
  initial: CampaignView;
  numbers: Option[];
  templates: TemplateOption[];
  groups: Option[];
  segments: Option[];
}) {
  const [name, setName] = useState(initial.name);
  const [numberId, setNumberId] = useState(initial.numberId ?? numbers[0]?.id ?? '');
  const [templateId, setTemplateId] = useState(initial.templateId ?? '');
  const [tags, setTags] = useState(initial.audience.tags.join(', '));
  const [groupIds, setGroupIds] = useState<string[]>(initial.audience.groupIds);
  const [segmentIds, setSegmentIds] = useState<string[]>(initial.audience.segmentIds);
  const [mapping, setMapping] = useState<Mapping[]>(initial.variableMapping);
  const [status, setStatus] = useState(initial.status);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [scheduleAt, setScheduleAt] = useState('');
  const [comment, setComment] = useState('');
  const first = useRef(true);
  const template = templates.find((t) => t.id === templateId);
  const varCount = template?.variables ?? 0;

  const payload = () => ({
    name: name.trim() || 'Untitled campaign',
    ...(numberId ? { numberId } : {}),
    ...(templateId ? { templateId } : {}),
    audience: {
      tags: tags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      groupIds,
      segmentIds,
      contactIds: [],
    },
    variableMapping: Array.from(
      { length: varCount },
      (_, i) => mapping[i] ?? { source: 'name' as const },
    ),
  });

  // Autosave (CAM-001): 1 s after the last change.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => {
      void saveCampaignAction(initial.id, payload()).then((r) => {
        if (r.ok) {
          setSaved(new Date().toLocaleTimeString('en-IN'));
          setStatus('draft');
          setEstimate(null);
          setError(null);
        } else setError(r.message);
      });
    }, 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- save whenever a field changes
  }, [name, numberId, templateId, tags, groupIds, segmentIds, mapping]);

  const setMap = (i: number, patch: Partial<Mapping>) =>
    setMapping((m) => {
      const next = [...m];
      next[i] = { ...(next[i] ?? { source: 'name' }), ...patch } as Mapping;
      return next;
    });

  const preview = template
    ? template.body.replace(/\{\{(\d{1,2})\}\}/g, (_, n: string) => {
        const m = mapping[Number(n) - 1];
        if (!m) return `{{${n}}}`;
        if (m.source === 'static') return m.value || `{{${n}}}`;
        return `[${SOURCES.find((s) => s.value === m.source)?.label ?? m.source}${m.source === 'custom' && m.key ? `: ${m.key}` : ''}]`;
      })
    : '';

  async function review() {
    setBusy(true);
    setError(null);
    const save = await saveCampaignAction(initial.id, payload());
    if (!save.ok) {
      setBusy(false);
      setError(save.message);
      return;
    }
    const r = await estimateAction(initial.id);
    setBusy(false);
    if (r.ok) setEstimate(r.value);
    else setError(r.message);
  }

  async function launch(mode: 'now' | 'schedule') {
    setBusy(true);
    setError(null);
    const r = await launchAction(
      initial.id,
      mode,
      mode === 'schedule' ? new Date(scheduleAt).toISOString() : undefined,
    );
    setBusy(false);
    setConfirming(false);
    if (r.ok) window.location.reload();
    else
      setError(r.shortfallPaise ? `${r.message} (short by ${inr(r.shortfallPaise)})` : r.message);
  }

  const st = CAMPAIGN_LABEL[status] ?? { label: status, tone: 'neutral' as const };
  const shortfall = estimate ? BigInt(estimate.shortfallPaise) : 0n;
  const needsApproval = initial.approvalRequired && status !== 'approved';

  return (
    <div className="max-w-3xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">
            <Link href="/app/campaigns" className="hover:underline">
              Campaigns
            </Link>{' '}
            / {initial.name}
          </p>
          <h1 className="text-2xl font-bold">Campaign</h1>
        </div>
        <div className="text-right">
          <Badge tone={st.tone}>{st.label}</Badge>
          <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
            {saved ? `Draft saved ${saved}` : ' '}
          </p>
        </div>
      </div>
      {initial.lastLaunchError && (
        <Alert tone="danger">
          The last launch did not start: {initial.lastLaunchError.message}
          {initial.lastLaunchError.shortfallPaise
            ? ` (short by ${inr(initial.lastLaunchError.shortfallPaise)})`
            : ''}
        </Alert>
      )}
      {status === 'scheduled' && initial.schedule && (
        <Alert tone="info">
          Scheduled for {new Date(initial.schedule.at).toLocaleString('en-IN')}. Funds are reserved
          at the start time; if the balance is short then, the campaign will not start. Editing
          returns it to draft.
        </Alert>
      )}
      {initial.approval?.state === 'rejected' && (
        <Alert tone="warning">
          Approval was declined{initial.approval.comment ? `: ${initial.approval.comment}` : '.'}
        </Alert>
      )}

      <Card>
        <h2 className="font-semibold">1. Setup</h2>
        <div className="mt-3 space-y-3">
          <Field
            id="c-name"
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
          />
          <div className="space-y-1.5">
            <label htmlFor="c-number" className="block text-sm font-medium">
              WhatsApp number
            </label>
            <select
              id="c-number"
              className={selectCls}
              value={numberId}
              onChange={(e) => setNumberId(e.target.value)}
            >
              {numbers.length === 0 && <option value="">No connected number</option>}
              {numbers.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="c-template" className="block text-sm font-medium">
              Template (approved only)
            </label>
            <select
              id="c-template"
              className={selectCls}
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
            >
              <option value="">Choose a template</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </Card>

      <Card>
        <h2 className="font-semibold">2. Audience</h2>
        <div className="mt-3 space-y-3">
          <Field
            id="c-tags"
            label="Contacts with any of these tags"
            hint="Separate tags with commas"
            value={tags}
            onChange={(e) => setTags(e.target.value)}
          />
          {groups.length > 0 && (
            <fieldset>
              <legend className="text-sm font-medium">Groups</legend>
              {groups.map((g) => (
                <label key={g.id} className="mt-1 flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={groupIds.includes(g.id)}
                    onChange={(e) =>
                      setGroupIds((v) =>
                        e.target.checked ? [...v, g.id] : v.filter((x) => x !== g.id),
                      )
                    }
                  />
                  {g.label}
                </label>
              ))}
            </fieldset>
          )}
          {segments.length > 0 && (
            <fieldset>
              <legend className="text-sm font-medium">Segments</legend>
              {segments.map((s) => (
                <label key={s.id} className="mt-1 flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={segmentIds.includes(s.id)}
                    onChange={(e) =>
                      setSegmentIds((v) =>
                        e.target.checked ? [...v, s.id] : v.filter((x) => x !== s.id),
                      )
                    }
                  />
                  {s.label}
                </label>
              ))}
            </fieldset>
          )}
        </div>
      </Card>

      <Card>
        <h2 className="font-semibold">3. Content</h2>
        {!template ? (
          <p className="mt-2 text-sm text-muted-foreground">Choose a template first.</p>
        ) : (
          <div className="mt-3 space-y-4">
            {Array.from({ length: varCount }, (_, i) => {
              const m = mapping[i] ?? { source: 'name' as const };
              return (
                <fieldset key={i} className="space-y-2 rounded-lg border border-border p-3">
                  <legend className="px-1 text-sm font-medium">{`Variable {{${i + 1}}}`}</legend>
                  <label
                    htmlFor={`v-src-${i}`}
                    className="sr-only"
                  >{`Source for {{${i + 1}}}`}</label>
                  <select
                    id={`v-src-${i}`}
                    className={selectCls}
                    value={m.source}
                    onChange={(e) => setMap(i, { source: e.target.value as Mapping['source'] })}
                  >
                    {SOURCES.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                  {m.source === 'custom' && (
                    <Field
                      id={`v-key-${i}`}
                      label="Custom field key"
                      value={m.key ?? ''}
                      onChange={(e) => setMap(i, { key: e.target.value })}
                    />
                  )}
                  {m.source === 'static' ? (
                    <Field
                      id={`v-val-${i}`}
                      label={`Text for {{${i + 1}}}`}
                      value={m.value ?? ''}
                      onChange={(e) => setMap(i, { value: e.target.value })}
                    />
                  ) : (
                    <Field
                      id={`v-fb-${i}`}
                      label={`Fallback for {{${i + 1}}} (optional)`}
                      value={m.fallback ?? ''}
                      onChange={(e) => setMap(i, { fallback: e.target.value })}
                    />
                  )}
                </fieldset>
              );
            })}
            <figure className="rounded-lg bg-chat-canvas p-3">
              <figcaption className="sr-only">Message preview</figcaption>
              <p className="max-w-md rounded-lg bg-bubble-out px-3 py-2 text-sm text-bubble-out-foreground">
                {preview}
              </p>
            </figure>
          </div>
        )}
      </Card>

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">4. Review & cost</h2>
          <Button variant="secondary" onClick={() => void review()} disabled={busy || !template}>
            {busy ? 'Checking…' : estimate ? 'Check again' : 'Check eligibility and cost'}
          </Button>
        </div>
        {estimate && (
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <dl className="space-y-1 text-sm" aria-label="Eligibility">
              <div className="flex justify-between">
                <dt>Total selected</dt>
                <dd className="tabular-nums">{estimate.total}</dd>
              </div>
              <div className="flex justify-between font-semibold">
                <dt>Eligible</dt>
                <dd className="tabular-nums" data-testid="eligible-count">
                  {estimate.eligible}
                </dd>
              </div>
              {Object.entries(estimate.excluded).map(([k, n]) => (
                <div key={k} className="flex justify-between text-muted-foreground">
                  <dt>{EXCLUSION_LABEL[k] ?? k}</dt>
                  <dd className="tabular-nums">{n}</dd>
                </div>
              ))}
            </dl>
            <dl
              className="space-y-1 rounded-lg bg-surface-muted p-3 text-sm"
              aria-label="Cost estimate"
            >
              <div className="flex justify-between font-semibold">
                <dt>Estimated cost</dt>
                <dd className="tabular-nums" data-testid="estimate-total">
                  {inr(estimate.totalPaise)}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt>Available</dt>
                <dd className="tabular-nums">{inr(estimate.availablePaise)}</dd>
              </div>
              {shortfall > 0n ? (
                <div className="flex justify-between text-danger">
                  <dt>Short by</dt>
                  <dd className="tabular-nums">{inr(estimate.shortfallPaise)}</dd>
                </div>
              ) : (
                <div className="flex justify-between">
                  <dt>After reservation</dt>
                  <dd className="tabular-nums">
                    {inr(
                      (BigInt(estimate.availablePaise) - BigInt(estimate.totalPaise)).toString(),
                    )}
                  </dd>
                </div>
              )}
              <p className="pt-1 text-xs text-muted-foreground">
                Estimate, excluding GST{estimate.synthetic ? ' · synthetic dev/test prices' : ''}.
                The full estimate is reserved at launch; unused amounts are returned after sending.
              </p>
              {shortfall > 0n && (
                <Link
                  href="/app/billing/recharge"
                  className="text-sm font-semibold text-brand hover:underline"
                >
                  Recharge
                </Link>
              )}
            </dl>
          </div>
        )}
      </Card>

      <Card>
        <h2 className="font-semibold">5. Send</h2>
        {status === 'pending_approval' ? (
          initial.can.approve ? (
            <div className="mt-3 space-y-3">
              <p className="text-sm">This campaign is waiting for your approval.</p>
              <Field
                id="c-comment"
                label="Comment (optional)"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
              />
              <div className="flex gap-2">
                <Button
                  onClick={() =>
                    void decideAction(initial.id, true, comment).then(() =>
                      window.location.reload(),
                    )
                  }
                >
                  Approve
                </Button>
                <Button
                  variant="secondary"
                  onClick={() =>
                    void decideAction(initial.id, false, comment).then(() =>
                      window.location.reload(),
                    )
                  }
                >
                  Reject
                </Button>
              </div>
            </div>
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">
              Waiting for an owner or admin to approve it.
            </p>
          )
        ) : needsApproval ? (
          <div className="mt-3 space-y-2">
            <p className="text-sm text-muted-foreground">
              Campaigns in this organization need approval before sending.
            </p>
            <Button
              onClick={() =>
                void submitApprovalAction(initial.id).then((r) =>
                  r.ok ? window.location.reload() : setError(r.message),
                )
              }
            >
              Submit for approval
            </Button>
          </div>
        ) : (
          <div className="mt-3 space-y-4">
            {!estimate ? (
              <p className="text-sm text-muted-foreground">Check eligibility and cost first.</p>
            ) : confirming ? (
              <div
                role="alertdialog"
                aria-labelledby="confirm-launch"
                className="space-y-3 rounded-xl border border-border p-4"
              >
                <p id="confirm-launch" className="text-sm font-medium">
                  Reserve {inr(estimate.totalPaise)} and start sending to {estimate.eligible}{' '}
                  contacts? Messages that are sent cannot be recalled.
                </p>
                <div className="flex gap-2">
                  <Button onClick={() => void launch('now')} disabled={busy}>
                    Reserve {inr(estimate.totalPaise)} and launch
                  </Button>
                  <Button variant="secondary" onClick={() => setConfirming(false)}>
                    Back
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-end gap-3">
                <Button
                  onClick={() => setConfirming(true)}
                  disabled={busy || shortfall > 0n || estimate.eligible === 0}
                >
                  Send now
                </Button>
                <div className="w-56">
                  <Field
                    id="c-at"
                    type="datetime-local"
                    label="Or schedule (your local time)"
                    value={scheduleAt}
                    onChange={(e) => setScheduleAt(e.target.value)}
                  />
                </div>
                <Button
                  variant="secondary"
                  onClick={() => void launch('schedule')}
                  disabled={busy || !scheduleAt}
                >
                  Schedule
                </Button>
              </div>
            )}
            {estimate && shortfall > 0n && (
              <p className="text-sm text-muted-foreground">
                Recharge or reduce the audience to send now. A scheduled start reserves funds at the
                start time.
              </p>
            )}
          </div>
        )}
        {error && (
          <div className="mt-3">
            <Alert tone="danger">{error}</Alert>
          </div>
        )}
      </Card>
    </div>
  );
}
