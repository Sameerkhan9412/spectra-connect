'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useState } from 'react';
import { Alert, Button } from '@/components/ui';
import { usePoll } from '@/components/use-poll';
import type { ActionResult } from '@/server/actions';
import {
  deleteTemplateAction,
  submitTemplateAction,
  syncTemplatesAction,
  templateStatusAction,
} from '@/server/whatsapp-actions';

/** Submit / edit / delete, and a live status while the review is pending (TPL-003). */
export function TemplateActions(props: {
  templateId: string;
  status: string;
  canEdit: boolean;
  canSubmit: boolean;
}) {
  const router = useRouter();
  const [submitted, submitAction, submitting] = useActionState(submitTemplateAction, null);
  const [deleted, deleteAction, deleting] = useActionState(deleteTemplateAction, null);
  const watching = props.status === 'pending' || Boolean(submitted?.ok);
  const live = usePoll<string>(
    () => templateStatusAction(props.templateId),
    (v) => watching && (!v || v === 'pending' || v === 'draft'),
    1500,
    [props.templateId, watching],
  );
  useEffect(() => {
    if (watching && live && live !== 'pending' && live !== 'draft' && live !== props.status)
      router.refresh();
  }, [live, watching, props.status, router]);

  return (
    <div className="mt-6 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap gap-2">
        {props.canSubmit && (
          <form action={submitAction}>
            <input type="hidden" name="templateId" value={props.templateId} />
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Submitting…' : 'Submit for review'}
            </Button>
          </form>
        )}
        {props.canEdit && (
          <Link
            href={`/app/templates/${props.templateId}?edit=1`}
            className="rounded-lg border border-border bg-surface px-4 py-2.5 text-sm font-semibold hover:bg-surface-muted"
          >
            Edit
          </Link>
        )}
        <form
          action={deleteAction}
          onSubmit={(e) => {
            if (!window.confirm('Delete this template? This cannot be undone.')) e.preventDefault();
          }}
        >
          <input type="hidden" name="templateId" value={props.templateId} />
          <Button variant="danger" type="submit" disabled={deleting}>
            Delete
          </Button>
        </form>
      </div>
      {submitted && <Alert tone={submitted.ok ? 'info' : 'danger'}>{submitted.message}</Alert>}
      {deleted && !deleted.ok && <Alert tone="danger">{deleted.message}</Alert>}
      {watching && (!live || live === 'pending') && (
        <p role="status" className="text-xs text-muted-foreground">
          Waiting for the review result…
        </p>
      )}
    </div>
  );
}

export function SyncTemplatesButton() {
  const [pending, setPending] = useState(false);
  const [res, setRes] = useState<ActionResult | null>(null);
  return (
    <span className="flex items-center gap-2">
      <Button
        variant="secondary"
        disabled={pending}
        onClick={() => {
          setPending(true);
          void syncTemplatesAction().then((r) => {
            setPending(false);
            setRes(r);
          });
        }}
      >
        {pending ? 'Syncing…' : 'Sync from WhatsApp'}
      </Button>
      {res && (
        <span role="status" className={`text-xs ${res.ok ? 'text-success' : 'text-danger'}`}>
          {res.message}
        </span>
      )}
    </span>
  );
}
