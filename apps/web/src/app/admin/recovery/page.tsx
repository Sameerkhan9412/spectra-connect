import { IDENTITY_CHECKS, listMfaRecoveries, mfaRecoveryStats } from '@spectra/core';
import { Badge, Card, Field, Select } from '@/components/ui';
import {
  mfaRecoveryCancelAction,
  mfaRecoveryDecideAction,
  mfaRecoveryRequestAction,
} from '@/server/admin-actions';
import { AdminForm, TextArea } from '../admin-form';
import { adminRead, when } from '../data';

const TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral' | 'info'> = {
  pending_approval: 'warning',
  scheduled: 'info',
  completed: 'success',
  rejected: 'danger',
  cancelled: 'neutral',
  expired: 'neutral',
};

/**
 * AUTH-012 (D-059): owner two-factor recovery. Follow `docs/runbooks/MFA_RECOVERY.md` before
 * opening a request. A second administrator approves; the reset happens after a waiting period;
 * the owner is emailed at every step and can cancel. No secret or code is ever shown here.
 */
export default async function RecoveryPage() {
  const { rows, stats } = await adminRead(async (rt) => ({
    rows: await listMfaRecoveries(rt.admin),
    stats: await mfaRecoveryStats(rt.admin),
  }));
  return (
    <>
      <h1 className="text-2xl font-semibold">Account recovery (two-factor)</h1>
      <p className="text-sm text-muted-foreground">
        For organization owners who lost their two-factor device and backup codes. Members recover
        through their organization owner. Platform administrators use the emergency procedure. Open
        recoveries: {stats.open} · completed in 24 h: {stats.completed24h} · limit hits in 24 h:{' '}
        {stats.limitHits24h}
      </p>
      <Card>
        <h2 className="mb-3 font-semibold">Open a recovery request</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          Complete the identity verification in the runbook first. Record at least two different
          checks, one of them a video ID match or a business document match. An email or a phone
          call alone never proves identity. Keep the evidence in the ticket, not here.
        </p>
        <AdminForm
          action={mfaRecoveryRequestAction}
          submitLabel="Open request"
          label="Open a recovery request"
        >
          <div className="grid gap-3 md:grid-cols-2">
            <Field
              id="rc-email"
              name="email"
              type="email"
              label="Owner's registered email"
              required
            />
            <Field id="rc-ticket" name="ticketRef" label="Support ticket" required />
            <Field
              id="rc-evidence"
              name="evidenceRef"
              label="Where the evidence is kept (ticket attachment)"
              required
            />
          </div>
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">Identity checks completed</legend>
            {Object.entries(IDENTITY_CHECKS).map(([k, label]) => (
              <label key={k} className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="identityChecks" value={k} className="mt-1" />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
          <TextArea id="rc-reason" name="reason" label="Reason" required />
        </AdminForm>
      </Card>
      <Card>
        <h2 className="mb-3 font-semibold">Requests</h2>
        {rows.length === 0 && <p className="text-sm text-muted-foreground">No requests.</p>}
        <ul className="space-y-4">
          {rows.map((r) => (
            <li key={r.id} className="space-y-2 border-t border-border pt-3 text-sm">
              <p>
                {r.target} · {r.organizations} organization(s) · ticket {r.ticketRef} ·{' '}
                <Badge tone={TONE[r.status] ?? 'neutral'}>{r.status.replace('_', ' ')}</Badge>
              </p>
              <p className="text-muted-foreground">
                {r.reason} · checks: {r.identityChecks.join(', ')} · requested by {r.requestedBy}{' '}
                {when(r.requestedAt)}
                {r.approvedBy ? ` · approved by ${r.approvedBy}` : ''}
              </p>
              {r.status === 'pending_approval' && (
                <p className="text-xs text-muted-foreground">
                  Needs a second approval by {when(r.approvalDeadline)}.
                </p>
              )}
              {r.effectiveAt && r.status === 'scheduled' && (
                <p className="text-xs text-muted-foreground">Takes effect {when(r.effectiveAt)}.</p>
              )}
              {r.closeReason && (
                <p className="text-xs text-muted-foreground">Closed: {r.closeReason}</p>
              )}
              {r.canApprove && (
                <AdminForm
                  action={mfaRecoveryDecideAction}
                  submitLabel="Record decision"
                  label={`Decide recovery ${r.id}`}
                >
                  <input type="hidden" name="id" value={r.id} />
                  <Select id={`rd-${r.id}`} name="decision" label="Decision">
                    <option value="approve">Approve (I checked the evidence independently)</option>
                    <option value="reject">Reject</option>
                  </Select>
                  <TextArea id={`rr-${r.id}`} name="reason" label="Reason" required />
                </AdminForm>
              )}
              {r.canWithdraw && (
                <AdminForm
                  action={mfaRecoveryDecideAction}
                  submitLabel="Withdraw request"
                  variant="secondary"
                  label={`Withdraw recovery ${r.id}`}
                >
                  <input type="hidden" name="id" value={r.id} />
                  <input type="hidden" name="decision" value="reject" />
                  <TextArea id={`rw-${r.id}`} name="reason" label="Why withdraw" required />
                </AdminForm>
              )}
              {r.status === 'scheduled' && (
                <AdminForm
                  action={mfaRecoveryCancelAction}
                  submitLabel="Cancel recovery"
                  variant="danger"
                  label={`Cancel recovery ${r.id}`}
                >
                  <input type="hidden" name="id" value={r.id} />
                  <TextArea id={`rx-${r.id}`} name="reason" label="Why cancel" required />
                </AdminForm>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
