'use client';

import Link from 'next/link';
import { useActionState } from 'react';
import { Alert, Button, Card, Field, Select } from '@/components/ui';
import { usePoll } from '@/components/use-poll';
import {
  commitImportAction,
  importStatusAction,
  previewImportAction,
  type ImportPreviewResult,
  type ImportStatus,
} from '@/server/contact-actions';

function Step({ n, label, active }: { n: number; label: string; active: boolean }) {
  return (
    <li
      className={`flex items-center gap-2 text-sm ${active ? 'font-semibold text-foreground' : 'text-muted-foreground'}`}
      aria-current={active ? 'step' : undefined}
    >
      <span
        className={`grid size-6 place-items-center rounded-full text-xs ${active ? 'bg-brand text-brand-foreground' : 'bg-surface-muted'}`}
      >
        {n}
      </span>
      {label}
    </li>
  );
}

/** Import runs in the background (5d); this follows it until it finishes. */
function ImportProgress({ jobId }: { jobId: string }) {
  const s = usePoll<ImportStatus>(
    () => importStatusAction(jobId),
    (v) => !v || v.status === 'queued' || v.status === 'running',
    1500,
    [jobId],
  );
  if (!s || s.status === 'queued' || s.status === 'running') {
    return <Alert tone="info">Importing in the background… You can leave this page.</Alert>;
  }
  if (s.status === 'completed' && s.counts) {
    return (
      <Alert tone="success">
        Imported {s.counts.imported}, updated {s.counts.updated}, skipped {s.counts.skipped}.
      </Alert>
    );
  }
  return <Alert tone="danger">{s.failureReason ?? 'The import did not finish.'}</Alert>;
}

export function ImportWizard() {
  const [preview, previewAction, previewing] = useActionState<ImportPreviewResult | null, FormData>(
    previewImportAction,
    null,
  );
  const [commit, commitAction, committing] = useActionState(commitImportAction, null);
  const p = preview && preview.ok && 'preview' in preview ? preview.preview : null;
  const step = commit?.ok ? 3 : p ? 2 : 1;

  return (
    <div className="space-y-6">
      <ol className="flex flex-wrap gap-6" aria-label="Import steps">
        <Step n={1} label="File and consent" active={step === 1} />
        <Step n={2} label="Review" active={step === 2} />
        <Step n={3} label="Done" active={step === 3} />
      </ol>

      {step === 1 && (
        <Card>
          <form action={previewAction} className="space-y-5">
            {preview && !preview.ok && <Alert tone="danger">{preview.message}</Alert>}
            <div className="space-y-1.5">
              <label htmlFor="file" className="block text-sm font-medium">
                CSV file (required)
              </label>
              <input
                id="file"
                name="file"
                type="file"
                accept=".csv,text/csv"
                required
                className="block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-brand-soft file:px-3 file:py-2 file:font-semibold file:text-brand-soft-foreground"
              />
              <p className="text-xs text-muted-foreground">
                Up to 10 MB. Needs a header row and a phone number column. Indian numbers may omit
                +91.
              </p>
            </div>
            <fieldset className="space-y-3 rounded-xl border border-border p-4">
              <legend className="px-1 text-sm font-semibold">
                How did these contacts agree to receive WhatsApp messages?
              </legend>
              <div className="flex flex-wrap gap-4 text-sm">
                {(['utility', 'marketing', 'authentication'] as const).map((s) => (
                  <label key={s} className="flex items-center gap-2 capitalize">
                    <input
                      type="checkbox"
                      name="scopes"
                      value={s}
                      className="size-4 accent-[var(--brand)]"
                    />{' '}
                    {s}
                  </label>
                ))}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Select id="consentSource" name="consentSource" label="Source" defaultValue="form">
                  <option value="form">Website or checkout form</option>
                  <option value="manual">Recorded in store or by phone</option>
                  <option value="import">Previous system</option>
                </Select>
                <Field
                  id="consentDate"
                  name="consentDate"
                  type="date"
                  label="Date consent was given"
                  hint="Required when you tick a message type. Cannot be in the future."
                />
              </div>
              <Field
                id="evidenceNote"
                name="evidenceNote"
                label="Evidence"
                hint="For example: checkout checkbox version 3"
              />
              <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">
                If you do not tick a message type, contacts are imported with consent “unknown” and
                cannot receive business-initiated templates of that type.
              </p>
            </fieldset>
            <Button type="submit" disabled={previewing}>
              {previewing ? 'Checking file…' : 'Check file'}
            </Button>
          </form>
        </Card>
      )}

      {step === 2 && p && (
        <Card>
          <h2 className="font-semibold">Review before importing</h2>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-5">
            {[
              ['Rows', p.counts.total],
              ['Valid', p.counts.valid],
              ['Invalid', p.counts.invalid],
              ['Duplicate in file', p.counts.duplicateInFile],
              ['Already a contact', p.counts.existing],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-lg bg-surface-muted p-3">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-xl font-bold">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">
            Phone column detected: <strong>{p.mapping.phone}</strong>
            {p.mapping.name ? `, name: ${p.mapping.name}` : ''}
            {p.mapping.email ? `, email: ${p.mapping.email}` : ''}.
          </p>
          {p.errors.length > 0 && (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer font-medium">
                Show row problems ({p.errors.length} shown)
              </summary>
              <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                {p.errors.map((e) => (
                  <li key={`${e.row}-${e.reason}`}>
                    Row {e.row}: {e.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {p.overQuota ? (
            <div className="mt-4">
              <Alert tone="danger">
                This import would exceed your contact limit ({p.remaining} remaining). Remove rows
                and try again.
              </Alert>
            </div>
          ) : (
            <form action={commitAction} className="mt-5 space-y-3">
              {commit && !commit.ok && <Alert tone="danger">{commit.message}</Alert>}
              <input type="hidden" name="jobId" value={p.jobId} />
              <Select
                id="duplicatePolicy"
                name="duplicatePolicy"
                label="Contacts that already exist"
                defaultValue="skip"
              >
                <option value="skip">Skip them</option>
                <option value="update">Update name, email and add tags</option>
              </Select>
              <Button type="submit" disabled={committing}>
                {committing ? 'Starting…' : `Import ${p.counts.valid} contacts`}
              </Button>
            </form>
          )}
        </Card>
      )}

      {step === 3 && commit?.ok && commit.data?.jobId && (
        <Card>
          <ImportProgress jobId={commit.data.jobId} />
          <p className="mt-3 text-sm text-muted-foreground">
            The uploaded file is not kept. Row problem details are kept for 7 days.
          </p>
          <Link href="/app/contacts" className="mt-4 inline-block font-semibold text-brand">
            View contacts
          </Link>
        </Card>
      )}
    </div>
  );
}
