import { listPricingVersions } from '@spectra/core';
import { Badge, Card, Field, Select } from '@/components/ui';
import { createPricingAction, verifyPricingAction } from '@/server/admin-actions';
import { AdminForm } from '../admin-form';
import { adminRead, when } from '../data';

/** ADMIN-004 (BILL-022/025): pricing versions; verification activates a draft (re-auth, audited). */
export default async function PricingPage() {
  const versions = await adminRead((rt) => listPricingVersions(rt.admin));
  return (
    <>
      <h1 className="text-2xl font-semibold">Pricing versions</h1>
      <p className="text-sm text-muted-foreground">
        Verified versions are immutable. Synthetic versions are test data and are refused in
        production. New versions are created from official provider rates (BILL-022) [VERIFY each
        source].
      </p>
      <Card>
        <h2 className="mb-3 font-semibold">New pricing version (draft)</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          Copy rates from the official rate card; never estimate them. A draft is not used until it
          is verified. One rate per line: category, market (2-letter country or OTHER), currency,
          amount in that currency, exchange rate to INR, then optionally the exchange-rate source
          and date. Example: <code>marketing,IN,INR,0.86,1</code>
        </p>
        <AdminForm
          action={createPricingAction}
          submitLabel="Create draft"
          label="New pricing version"
        >
          <div className="grid gap-3 md:grid-cols-2">
            <Select id="pv-scope" name="scopeKind" label="Applies to">
              <option value="global">Everyone (global)</option>
              <option value="plan">A plan</option>
              <option value="org">One organization</option>
            </Select>
            <Field
              id="pv-ref"
              name="scopeRef"
              label="Plan code or organization ID (if not global)"
            />
            <Field
              id="pv-from"
              name="effectiveFrom"
              type="datetime-local"
              label="Effective from (UTC)"
              required
            />
            <Select id="pv-mt" name="markupType" label="Markup type">
              <option value="bps">Percentage (basis points)</option>
              <option value="fixed">Fixed paise per message</option>
            </Select>
            <Field
              id="pv-mv"
              name="markupValue"
              label="Markup value"
              inputMode="numeric"
              required
            />
            <Field id="pv-src" name="sourceUrl" type="url" label="Official source URL (https)" />
            <Field id="pv-ret" name="retrievedAt" type="date" label="Source retrieved on" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="pv-rates" className="block text-sm font-medium">
              Rates (one per line)
            </label>
            <textarea
              id="pv-rates"
              name="rates"
              required
              rows={6}
              maxLength={40000}
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 font-mono text-sm"
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="synthetic" /> Synthetic test data (refused in production)
          </label>
        </AdminForm>
      </Card>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-1 pr-3">Scope</th>
                <th className="py-1 pr-3">Status</th>
                <th className="py-1 pr-3">Effective from</th>
                <th className="py-1 pr-3">Rates</th>
                <th className="py-1 pr-3">Markup</th>
                <th className="py-1 pr-3">Source</th>
                <th className="py-1"> </th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.id} className="border-t border-border align-top">
                  <td className="py-1 pr-3">{v.scope}</td>
                  <td className="py-1 pr-3">
                    <Badge tone={v.status === 'verified' ? 'success' : 'warning'}>{v.status}</Badge>{' '}
                    {v.synthetic && <Badge tone="danger">synthetic</Badge>}
                  </td>
                  <td className="py-1 pr-3">{when(v.effectiveFrom)}</td>
                  <td className="py-1 pr-3">{v.rates}</td>
                  <td className="py-1 pr-3">{v.markup}</td>
                  <td className="py-1 pr-3">{v.sourceUrl ?? '—'}</td>
                  <td className="py-1">
                    {v.status === 'draft' && (
                      <AdminForm
                        action={verifyPricingAction}
                        submitLabel="Verify"
                        variant="secondary"
                        label={`Verify version ${v.id}`}
                      >
                        <input type="hidden" name="id" value={v.id} />
                        <Field
                          id={`cr-${v.id}`}
                          name="changeReason"
                          label="Reason for the change (customers see it)"
                        />
                        <Field
                          id={`ur-${v.id}`}
                          name="urgentReason"
                          label="Urgent exception: provider-imposed reason (only if inside the notice period; a second administrator must verify)"
                        />
                        <Field
                          id={`bc-${v.id}`}
                          name="belowCostReason"
                          label="Below-cost reason (only if needed)"
                        />
                      </AdminForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
