import { listPricingVersions } from '@spectra/core';
import { Badge, Card, Field } from '@/components/ui';
import { verifyPricingAction } from '@/server/admin-actions';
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
