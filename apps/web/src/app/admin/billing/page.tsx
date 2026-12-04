import { listAdjustments, listRefundRequests } from '@spectra/core';
import { Badge, Card, Select } from '@/components/ui';
import { inr } from '@/lib/money';
import { decideAdjustmentAction, decideRefundAction } from '@/server/admin-actions';
import { AdminForm, TextArea } from '../admin-form';
import { adminRead, when } from '../data';

/** ADMIN-006 (BILL-019/020): refund decisions and wallet adjustments. */
export default async function AdminBillingPage() {
  const { refunds, adjustments } = await adminRead(async (rt) => ({
    refunds: await listRefundRequests(rt.admin),
    adjustments: await listAdjustments(rt.admin),
  }));
  return (
    <>
      <h1 className="text-2xl font-semibold">Refunds and adjustments</h1>
      <Card>
        <h2 className="mb-3 font-semibold">Refund requests</h2>
        {refunds.length === 0 && (
          <p className="text-sm text-muted-foreground">No refund requests.</p>
        )}
        <ul className="space-y-4">
          {refunds.map((r) => (
            <li key={r.id} className="space-y-2 border-t border-border pt-3 text-sm">
              <p>
                {inr(r.walletAmountPaise)} · organization {r.organizationId} ·{' '}
                <Badge>{r.status}</Badge> · {when(r.createdAt)}
              </p>
              {r.reason && <p className="text-muted-foreground">Customer reason: {r.reason}</p>}
              {r.status === 'requested' && (
                <AdminForm
                  action={decideRefundAction}
                  submitLabel="Record decision"
                  label={`Decide refund ${r.id}`}
                >
                  <input type="hidden" name="refundId" value={r.id} />
                  <Select id={`rd-${r.id}`} name="decision" label="Decision">
                    <option value="approve">Approve</option>
                    <option value="reject">Reject</option>
                  </Select>
                  <TextArea id={`rr-${r.id}`} name="reason" label="Reason" required />
                </AdminForm>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <h2 className="mb-3 font-semibold">Adjustments</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          Start an adjustment from the organization page.
        </p>
        {adjustments.length === 0 && (
          <p className="text-sm text-muted-foreground">No adjustments.</p>
        )}
        <ul className="space-y-4">
          {adjustments.map((a) => (
            <li key={a.id} className="space-y-2 border-t border-border pt-3 text-sm">
              <p>
                {a.direction === 'credit' ? 'Credit' : 'Debit'} {inr(a.amountPaise)} · organization{' '}
                {a.organizationId} · ticket {a.ticketRef} ·{' '}
                <Badge
                  tone={
                    a.status === 'applied'
                      ? 'success'
                      : a.status === 'rejected'
                        ? 'danger'
                        : a.status === 'expired' || a.status === 'cancelled'
                          ? 'neutral'
                          : 'warning'
                  }
                >
                  {a.status.replace('_', ' ')}
                </Badge>
                {a.singleApprover && <Badge tone="warning">single approver</Badge>}
              </p>
              <p className="text-muted-foreground">
                {a.reason} · requested by {a.requestedBy}{' '}
                {a.decidedBy ? `· decided by ${a.decidedBy}` : ''}
              </p>
              {a.status === 'pending_approval' && a.expiresAt && (
                <p className="text-xs text-muted-foreground">
                  Expires undecided {when(a.expiresAt)} (UTC).
                </p>
              )}
              {a.canDecide && (
                <AdminForm
                  action={decideAdjustmentAction}
                  submitLabel="Record decision"
                  label={`Decide adjustment ${a.id}`}
                >
                  <input type="hidden" name="adjustmentId" value={a.id} />
                  <Select id={`ad-${a.id}`} name="decision" label="Decision">
                    <option value="approve">Approve</option>
                    <option value="reject">Reject</option>
                  </Select>
                  <TextArea id={`ar-${a.id}`} name="reason" label="Reason" required />
                </AdminForm>
              )}
              {a.canCancel && (
                <AdminForm
                  action={decideAdjustmentAction}
                  submitLabel="Withdraw request"
                  variant="secondary"
                  label={`Withdraw adjustment ${a.id}`}
                >
                  <p className="text-xs text-muted-foreground">
                    Waiting for another administrator.
                  </p>
                  <input type="hidden" name="adjustmentId" value={a.id} />
                  <input type="hidden" name="decision" value="reject" />
                  <TextArea id={`aw-${a.id}`} name="reason" label="Why withdraw" required />
                </AdminForm>
              )}
              {a.decisionReason && (
                <p className="text-xs text-muted-foreground">Decision reason: {a.decisionReason}</p>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
