import { randomUUID } from 'node:crypto';
import { tenantDetail } from '@spectra/core';
import { Badge, Card, Field, Select } from '@/components/ui';
import { inr } from '@/lib/money';
import {
  adjustmentAction,
  breakGlassAction,
  revokeGrantAction,
  tenantStatusAction,
} from '@/server/admin-actions';
import { AdminForm, TextArea } from '../../admin-form';
import { adminRead, when } from '../../data';
import { ContentViewer } from './content-viewer';

/** ADMIN-002/003/009 and BILL-020: one organization, its status, adjustments, support access. */
export default async function TenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { t, threshold } = await adminRead(async (rt) => ({
    t: await tenantDetail(rt.admin, id),
    threshold: BigInt(rt.config.ADMIN_DUAL_APPROVAL_PAISE),
  }));
  const suspended = t.status === 'suspended';
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold">{t.name}</h1>
        <Badge tone={suspended ? 'danger' : 'success'}>{t.status}</Badge>
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        <Card>
          <p className="text-sm text-muted-foreground">Available</p>
          <p className="text-xl font-semibold" data-testid="tenant-available">
            {t.wallet ? inr(t.wallet.availablePaise) : '—'}
          </p>
        </Card>
        <Card>
          <p className="text-sm text-muted-foreground">Reserved / owed</p>
          <p className="text-xl font-semibold">
            {t.wallet ? `${inr(t.wallet.reservedPaise)} / ${inr(t.wallet.outstandingPaise)}` : '—'}
          </p>
        </Card>
        <Card>
          <p className="text-sm text-muted-foreground">Plan</p>
          <p className="text-xl font-semibold">
            {t.subscription ? `${t.subscription.planCode} · ${t.subscription.status}` : 'None'}
          </p>
        </Card>
        <Card>
          <p className="text-sm text-muted-foreground">Sent (30 days) · members</p>
          <p className="text-xl font-semibold">
            {t.sent30d} · {t.members}
          </p>
        </Card>
      </div>
      <Card>
        <h2 className="mb-2 font-semibold">Numbers and campaigns</h2>
        <p className="text-sm">
          {t.numbers.length
            ? t.numbers
                .map(
                  (n) =>
                    `${n.displayPhone || 'number'} (${n.status}${n.quality ? `, ${n.quality}` : ''})`,
                )
                .join(' · ')
            : 'No WhatsApp number connected.'}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          Campaigns:{' '}
          {Object.entries(t.campaigns)
            .map(([k, v]) => `${k} ${v}`)
            .join(' · ') || 'none'}{' '}
          · Open cases: {t.openCases} · Created {when(t.createdAt)} · {t.timezone}
        </p>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="mb-3 font-semibold">
            {suspended ? 'Reactivate organization' : 'Suspend organization'}
          </h2>
          <p className="mb-3 text-sm text-muted-foreground">
            {suspended
              ? 'Sending becomes possible again. Paused campaigns stay paused until the customer resumes them.'
              : 'The organization becomes read-only except billing; scheduled and running campaigns pause. The owner is emailed.'}
          </p>
          <AdminForm
            action={tenantStatusAction}
            submitLabel={suspended ? 'Reactivate' : 'Suspend'}
            variant={suspended ? 'primary' : 'danger'}
          >
            <input type="hidden" name="organizationId" value={t.id} />
            <input type="hidden" name="status" value={suspended ? 'active' : 'suspended'} />
            <TextArea
              id="status-reason"
              name="reason"
              label="Reason (recorded in both audit logs)"
              required
            />
          </AdminForm>
        </Card>
        <Card>
          <h2 className="mb-3 font-semibold">Wallet adjustment</h2>
          <p className="mb-3 text-sm text-muted-foreground">
            Posted as a new ledger entry; nothing is edited. If your adjustments to this
            organization in the last 24 hours add up to more than {inr(threshold)}, a second
            administrator must approve. A debit larger than the available balance becomes an amount
            owed, which pauses sending.
          </p>
          <AdminForm action={adjustmentAction} submitLabel="Post adjustment">
            <input type="hidden" name="organizationId" value={t.id} />
            <input type="hidden" name="clientRequestKey" value={randomUUID()} />
            <Select id="adj-direction" name="direction" label="Direction">
              <option value="credit">Credit (add to available)</option>
              <option value="debit">Debit (take from available)</option>
            </Select>
            <Field
              id="adj-amount"
              name="amountPaise"
              label="Amount in paise"
              inputMode="numeric"
              required
              hint="₹1 = 100 paise; for example 50000 is ₹500.00. Up to ₹10,00,000."
            />
            <Field id="adj-ticket" name="ticketRef" label="Ticket reference" required />
            <TextArea id="adj-reason" name="reason" label="Reason" required />
          </AdminForm>
        </Card>
      </div>

      <Card>
        <h2 className="mb-2 font-semibold">Support access (break-glass)</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          Customer contacts and messages are hidden unless you record a reason and ticket. The owner
          is notified, access expires automatically, and every read is audited.
        </p>
        {t.myGrants.length > 0 && (
          <ul className="mb-4 space-y-2 text-sm">
            {t.myGrants.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center gap-3">
                <span>
                  Your access to <strong>{g.scope}</strong> until {when(g.expiresAt)}
                </span>
                <AdminForm
                  action={revokeGrantAction}
                  submitLabel="Revoke"
                  variant="secondary"
                  label={`Revoke ${g.scope} access`}
                >
                  <input type="hidden" name="grantId" value={g.id} />
                </AdminForm>
              </li>
            ))}
          </ul>
        )}
        <div className="grid gap-4 lg:grid-cols-2">
          <AdminForm action={breakGlassAction} submitLabel="Grant access" variant="secondary">
            <input type="hidden" name="organizationId" value={t.id} />
            <Select id="bg-scope" name="scope" label="Data">
              <option value="messages">Messages</option>
              <option value="contacts">Contacts</option>
            </Select>
            <Select id="bg-minutes" name="minutes" label="For">
              <option value="30">30 minutes</option>
              <option value="60">60 minutes</option>
              <option value="240">4 hours</option>
            </Select>
            <Field id="bg-ticket" name="ticketRef" label="Ticket reference" required />
            <TextArea id="bg-reason" name="reason" label="Reason" required />
          </AdminForm>
          <ContentViewer organizationId={t.id} />
        </div>
      </Card>

      <Card>
        <h2 className="mb-2 font-semibold">Recent admin actions</h2>
        <ul className="space-y-1 text-sm">
          {t.audit.map((a, i) => (
            <li key={i}>
              {when(a.at)} · {a.action} · {a.actor}
              {a.reason ? ` · “${a.reason}”` : ''}
            </li>
          ))}
          {t.audit.length === 0 && <li className="text-muted-foreground">None yet.</li>}
        </ul>
      </Card>
    </>
  );
}
