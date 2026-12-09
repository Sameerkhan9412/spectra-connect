import { EVIDENCE_SOURCES, PROVIDER_STATUSES, type listMoneyDecisions } from '@spectra/core';
import { Badge, Card, Field, Select } from '@/components/ui';
import { inr } from '@/lib/money';
import { moneyDecisionDecideAction, moneyDecisionRequestAction } from '@/server/admin-actions';
import { AdminForm, TextArea } from '../admin-form';
import { when } from '../data';

type Decision = Awaited<ReturnType<typeof listMoneyDecisions>>[number];

const TITLES: Record<Decision['kind'], string> = {
  refund_mismatch: 'Resolve a refund amount mismatch',
  refund_release_unsent: 'Release a refund that never reached the provider',
  uncertain_send_charge: 'Charge an uncertain message',
};

const LABELS: Record<string, string> = {
  action: 'What approval does',
  walletDebitPaise: 'Debited from the wallet',
  releasePaise: 'Released to available',
  extraDebitPaise: 'Taken beyond the hold',
  providerRefundId: 'Provider refund',
  providerStatus: 'Provider status',
  providerAmountPaise: 'Amount at the provider',
  expectedProviderPaise: 'Amount we expected',
  differencePaise: 'Difference',
  requestedWalletPaise: 'Requested credit',
  requestedTaxPaise: 'Requested GST',
  providerRefunds: 'Provider refunds',
  checkedAt: 'Checked at',
  source: 'Evidence source',
  reference: 'Evidence reference',
  observedAt: 'Date in the evidence',
  messageId: 'Message',
  caseId: 'Case',
  amountPaise: 'Held amount',
  chargePaise: 'Amount that will be charged',
};

function Facts({ values }: { values: Record<string, string> }) {
  return (
    <dl className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[14rem_1fr]">
      {Object.entries(values).map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{LABELS[k] ?? k}</dt>
          <dd className="break-words">
            {k.endsWith('Paise')
              ? inr(v)
              : k === 'source'
                ? (EVIDENCE_SOURCES[v as keyof typeof EVIDENCE_SOURCES] ?? v)
                : v}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Two-person money decisions waiting for, or recently given, an answer. */
export function DecisionList({ decisions }: { decisions: Decision[] }) {
  const shown = decisions
    .filter((d) => d.status === 'pending_approval')
    .concat(decisions.filter((d) => d.status !== 'pending_approval').slice(0, 5));
  if (shown.length === 0) return null;
  return (
    <section aria-label="Money decisions" className="space-y-3">
      <h2 className="text-lg font-semibold">Money decisions (two administrators)</h2>
      {shown.map((d) => (
        <Card key={d.id}>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{TITLES[d.kind]}</h3>
            <Badge tone={d.status === 'pending_approval' ? 'warning' : 'neutral'}>
              {d.status.replace(/_/g, ' ')}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Ticket {d.ticketRef} · requested by {d.requestedBy} on {when(d.requestedAt)} ·
            organization {d.organizationId}
          </p>
          <p className="mt-1 text-sm">{d.reason}</p>
          <Facts values={d.evidence} />
          <Facts values={d.effect} />
          {d.decidedBy && (
            <p className="mt-2 text-sm">
              Decided by {d.decidedBy}: {d.decisionReason}
            </p>
          )}
          {d.canDecide && (
            <div className="mt-3">
              <AdminForm
                action={moneyDecisionDecideAction}
                submitLabel="Record my decision"
                label={`Decide request ${d.id}`}
              >
                <input type="hidden" name="decisionId" value={d.id} />
                <Select id={`dd-${d.id}`} name="decision" label="Decision">
                  <option value="reject">Reject</option>
                  <option value="approve">Approve and apply</option>
                </Select>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="evidenceChecked" value="yes" className="mt-1" />
                  <span>I checked the ticket and the evidence myself.</span>
                </label>
                <TextArea id={`dr-${d.id}`} name="reason" label="Your reason" required />
              </AdminForm>
            </div>
          )}
          {d.canCancel && (
            <div className="mt-3">
              <p className="mb-2 text-sm">A different administrator must approve this.</p>
              <AdminForm
                action={moneyDecisionDecideAction}
                submitLabel="Withdraw my request"
                variant="secondary"
                label={`Withdraw request ${d.id}`}
              >
                <input type="hidden" name="decisionId" value={d.id} />
                <input type="hidden" name="decision" value="reject" />
                <TextArea id={`dw-${d.id}`} name="reason" label="Why" required />
              </AdminForm>
            </div>
          )}
        </Card>
      ))}
    </section>
  );
}

export function RequestForm({ caseId, kind }: { caseId: string; kind: Decision['kind'] }) {
  return (
    <div className="mt-3 rounded border border-border p-3">
      <h3 className="text-sm font-semibold">{TITLES[kind]}</h3>
      <p className="mb-2 text-sm text-muted-foreground">
        {kind === 'uncertain_send_charge'
          ? 'Charge only when Meta shows the message as delivered, read or billed. A missing status is not evidence.'
          : 'The amounts come from the payment provider; nobody types them.'}{' '}
        A second administrator must approve.
      </p>
      <AdminForm
        action={moneyDecisionRequestAction}
        submitLabel="Request approval"
        label={`Request approval for case ${caseId}`}
      >
        <input type="hidden" name="caseId" value={caseId} />
        <input type="hidden" name="kind" value={kind} />
        <Field
          id={`t-${caseId}`}
          name="ticketRef"
          label="Support ticket reference"
          placeholder="SUP-1234"
          required
        />
        {kind === 'uncertain_send_charge' && (
          <>
            <Select id={`es-${caseId}`} name="evidenceSource" label="Evidence source">
              {Object.entries(EVIDENCE_SOURCES).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </Select>
            <Field
              id={`er-${caseId}`}
              name="evidenceRef"
              label="Where the evidence is kept"
              required
            />
            <Select id={`ps-${caseId}`} name="providerStatus" label="Status Meta shows">
              {PROVIDER_STATUSES.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </Select>
            <Field
              id={`oa-${caseId}`}
              name="observedAt"
              label="Date in the evidence"
              type="date"
              required
            />
          </>
        )}
        <TextArea id={`why-${caseId}`} name="reason" label="Justification" required />
      </AdminForm>
    </div>
  );
}
