'use client';

import { useState } from 'react';
import { Alert, Button } from '@/components/ui';
import { usePoll } from '@/components/use-poll';
import type { ActionResult } from '@/server/actions';
import { listExportsAction, requestExportAction, type ExportRow } from '@/server/contact-actions';

const LABEL: Record<string, string> = {
  queued: 'Preparing…',
  ready: 'Ready',
  failed: 'Failed',
  expired: 'Link expired',
};

/** CRM-012: exports are prepared in the background; links work for 15 minutes. */
export function ExportPanel() {
  const [round, setRound] = useState(0);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<ActionResult | null>(null);
  const rows = usePoll<ExportRow[]>(
    () => listExportsAction(),
    (v) => !v || v.some((e) => e.status === 'queued'),
    1500,
    [round],
  );
  return (
    <section aria-labelledby="exports-title" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="exports-title" className="font-semibold">
          Exports
        </h2>
        <Button
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={() => {
            setPending(true);
            void requestExportAction().then((res) => {
              setPending(false);
              setFeedback(res);
              setRound((n) => n + 1);
            });
          }}
        >
          {pending ? 'Requesting…' : 'Export CSV'}
        </Button>
      </div>
      {feedback && !feedback.ok && <Alert tone="danger">{feedback.message}</Alert>}
      {rows && rows.length > 0 ? (
        <ul className="divide-y divide-border text-sm">
          {rows.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>
                {new Date(e.createdAt).toLocaleString()} ·{' '}
                <span className={e.status === 'failed' ? 'text-danger' : 'text-muted-foreground'}>
                  {LABEL[e.status] ?? e.status}
                  {e.status === 'ready' ? ` · ${e.rows} contacts` : ''}
                  {e.failureReason ? ` · ${e.failureReason}` : ''}
                </span>
              </span>
              {e.status === 'ready' && (
                // A file download, not page navigation, so a plain anchor.
                <a
                  href={`/app/contacts/export/${e.id}`}
                  className="font-semibold text-brand hover:underline"
                >
                  Download
                </a>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          Download links work for 15 minutes and only for you.
        </p>
      )}
    </section>
  );
}
