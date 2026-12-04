import {
  IDENTITY_CHECKS,
  listMfaEscalations,
  listMfaRecoveries,
  mfaRecoveryStats,
} from '@spectra/core';
import { Badge, Card, Field, Select } from '@/components/ui';
import {
  evidenceDeletedAction,
  mfaEscalationDecideAction,
  mfaEscalationRequestAction,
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
  const { rows, stats, escalations } = await adminRead(async (rt) => ({
    rows: await listMfaRecoveries(rt.admin),
    stats: await mfaRecoveryStats(rt.admin),
    escalations: await listMfaEscalations(rt.admin),
  }));
  return (
    <>
      <h1 className="text-2xl font-semibold">Account recovery (two-factor)</h1>
      <p className="text-sm text-muted-foreground">
        For organization owners who lost their two-factor device and backup codes. Members recover
        through their organization owner. Platform administrators use the emergency procedure. Open
        recoveries: {stats.open} · completed in 24 h: {stats.completed24h} · limit hits in 24 h:{' '}
        {stats.limitHits24h} · evidence overdue for deletion: {stats.evidenceOverdue}
      </p>
      <p className="text-sm text-muted-foreground">
        Limits: {stats.limits.requestsPerAdminPerDay} requests and{' '}
        {stats.limits.failedLookupsPerAdminPerDay} unmatched lookups per administrator per day;{' '}
        {stats.limits.requestsPerPersonPer30Days} requests per person in 30 days. Ticket evidence is
        deleted within {stats.limits.evidenceRetentionDays} days of closing a case.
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
              {r.evidenceDueAt && !r.evidenceDeletedAt && (
                <AdminForm
                  action={evidenceDeletedAction}
                  submitLabel="Confirm evidence deleted"
                  variant="secondary"
                  label={`Evidence for recovery ${r.id}`}
                >
                  <input type="hidden" name="id" value={r.id} />
                  <p
                    className={
                      r.evidenceOverdue ? 'text-xs text-danger' : 'text-xs text-muted-foreground'
                    }
                  >
                    Delete the ticket evidence by {when(r.evidenceDueAt)}, then confirm here.
                  </p>
                </AdminForm>
              )}
              {r.evidenceDeletedAt && (
                <p className="text-xs text-muted-foreground">
                  Evidence deleted {when(r.evidenceDeletedAt)}.
                </p>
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
      <Card>
        <h2 className="mb-3 font-semibold">Escalations (above a limit)</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          For a legitimate request refused by a limit. Another administrator must approve the
          escalation; it then lets you open one request for that email within 24 hours. Every step
          is audited.
        </p>
        <AdminForm
          action={mfaEscalationRequestAction}
          submitLabel="Ask for an escalation"
          label="Ask for an escalation"
        >
          <div className="grid gap-3 md:grid-cols-2">
            <Field id="es-email" name="email" type="email" label="Owner's email" required />
            <Field id="es-ticket" name="ticketRef" label="Support ticket" required />
          </div>
          <TextArea id="es-reason" name="reason" label="Why the limit should be passed" required />
        </AdminForm>
        {escalations.length > 0 && (
          <ul className="mt-4 space-y-3">
            {escalations.map((e) => (
              <li key={e.id} className="space-y-2 border-t border-border pt-3 text-sm">
                <p>
                  {e.email} · ticket {e.ticketRef} ·{' '}
                  <Badge tone={e.status === 'approved' ? 'success' : 'neutral'}>
                    {e.status.replace('_', ' ')}
                  </Badge>
                </p>
                <p className="text-muted-foreground">
                  {e.reason} · asked by {e.requestedBy} · until {when(e.expiresAt)}
                </p>
                {e.canDecide && (
                  <AdminForm
                    action={mfaEscalationDecideAction}
                    submitLabel="Record escalation decision"
                    label={`Decide escalation ${e.id}`}
                  >
                    <input type="hidden" name="id" value={e.id} />
                    <Select id={`ed-${e.id}`} name="decision" label="Decision">
                      <option value="approve">Approve (I reviewed the ticket)</option>
                      <option value="reject">Reject</option>
                    </Select>
                    <TextArea id={`er-${e.id}`} name="reason" label="Decision reason" required />
                  </AdminForm>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
