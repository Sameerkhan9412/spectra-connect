import { listCases } from '@spectra/core';
import { Card, Select } from '@/components/ui';
import { caseAction, unknownOutcomeAction } from '@/server/admin-actions';
import { AdminForm, TextArea } from '../admin-form';
import { adminRead, when } from '../data';

/** ADMIN-007: reconciliation cases with notes and resolution (audited). */
export default async function CasesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const sp = await searchParams;
  const status = sp.status === 'resolved' ? 'resolved' : 'open';
  const cases = await adminRead((rt) => listCases(rt.admin, { status }));
  return (
    <>
      <h1 className="text-2xl font-semibold">Reconciliation cases</h1>
      <p className="text-sm">
        Showing {status} cases ·{' '}
        <a
          href={`/admin/cases?status=${status === 'open' ? 'resolved' : 'open'}`}
          className="text-brand underline"
        >
          show {status === 'open' ? 'resolved' : 'open'}
        </a>
      </p>
      {cases.length === 0 && <p className="text-sm text-muted-foreground">No {status} cases.</p>}
      {cases.map((c) => (
        <Card key={c.id}>
          <h2 className="font-semibold">{c.kind.replace(/_/g, ' ')}</h2>
          <p className="text-sm text-muted-foreground">
            {when(c.createdAt)} · opened by {c.openedBy}
            {c.organizationId ? ` · organization ${c.organizationId}` : ''}
          </p>
          <p className="mt-1 text-sm">
            {Object.entries(c.refs)
              .map(([k, v]) => `${k}: ${v}`)
              .join(' · ')}
            {c.expected ? ` · expected ${c.expected}` : ''}
            {c.actual ? ` · actual ${c.actual}` : ''}
          </p>
          {c.notes.length > 0 && (
            <ul className="mt-2 space-y-1 text-sm">
              {c.notes.map((n, i) => (
                <li key={i} className="rounded bg-surface-muted px-2 py-1">
                  {when(n.at)} · {n.by}: {n.text}
                </li>
              ))}
            </ul>
          )}
          {c.status === 'open' && c.kind === 'unknown_outcome_escalated' && (
            <div className="mt-3 rounded border border-border p-3">
              <p className="text-sm">
                Uncertain send: the amount is still held. Decide only on evidence from Meta&apos;s
                records (runbook: Uncertain message outcomes). Never re-send from here.
              </p>
              <AdminForm
                action={unknownOutcomeAction}
                submitLabel="Record decision"
                label={`Decide uncertain send ${c.id}`}
              >
                <input type="hidden" name="caseId" value={c.id} />
                <Select id={`ud-${c.id}`} name="decision" label="Decision">
                  <option value="release">Release the held amount (not sent or not billed)</option>
                  <option value="charge">Charge (Meta shows delivered or billed)</option>
                </Select>
                <TextArea id={`ue-${c.id}`} name="reason" label="Evidence" required />
              </AdminForm>
            </div>
          )}
          {c.status === 'open' && (
            <div className="mt-3 grid gap-4 md:grid-cols-2">
              <AdminForm
                action={caseAction}
                submitLabel="Add note"
                variant="secondary"
                label={`Note on case ${c.id}`}
              >
                <input type="hidden" name="caseId" value={c.id} />
                <TextArea id={`n-${c.id}`} name="text" label="Note" required />
              </AdminForm>
              {c.kind !== 'unknown_outcome_escalated' && (
                <AdminForm
                  action={caseAction}
                  submitLabel="Resolve case"
                  label={`Resolve case ${c.id}`}
                >
                  <input type="hidden" name="caseId" value={c.id} />
                  <input type="hidden" name="resolve" value="true" />
                  <TextArea id={`r-${c.id}`} name="text" label="How it was resolved" required />
                </AdminForm>
              )}
            </div>
          )}
        </Card>
      ))}
    </>
  );
}
