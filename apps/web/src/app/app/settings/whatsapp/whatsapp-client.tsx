'use client';

import { useActionState, useState } from 'react';
import { useGuardedAction } from '@/components/guarded-action';
import { Alert, Button, Field } from '@/components/ui';
import type { ActionResult } from '@/server/actions';
import {
  connectMockNumberAction,
  disconnectNumberAction,
  refreshHealthAction,
} from '@/server/whatsapp-actions';

export function ConnectMockButton() {
  const [pending, setPending] = useState(false);
  const [res, setRes] = useState<ActionResult | null>(null);
  return (
    <div className="space-y-3">
      <Button
        disabled={pending}
        onClick={() => {
          setPending(true);
          void connectMockNumberAction().then((r) => {
            setPending(false);
            setRes(r);
          });
        }}
      >
        {pending ? 'Connecting…' : 'Connect test number'}
      </Button>
      {res && !res.ok && <Alert tone="danger">{res.message}</Alert>}
    </div>
  );
}

export function NumberActions({ numberId }: { numberId: string }) {
  const [health, healthAction, healthPending] = useActionState(refreshHealthAction, null);
  const disconnect = useGuardedAction(disconnectNumberAction);
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="mt-5 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap gap-2">
        <form action={healthAction}>
          <input type="hidden" name="numberId" value={numberId} />
          <Button variant="secondary" size="sm" type="submit" disabled={healthPending}>
            {healthPending ? 'Checking…' : 'Refresh health'}
          </Button>
        </form>
        <Button variant="danger" size="sm" onClick={() => setConfirming((v) => !v)}>
          Disconnect…
        </Button>
      </div>
      {health && <Alert tone={health.ok ? 'success' : 'danger'}>{health.message}</Alert>}
      {confirming && (
        <form action={disconnect.submit} className="space-y-3 rounded-xl border border-danger p-4">
          <p className="text-sm">
            Sending stops immediately and scheduled campaigns using this number will pause. Message
            history is kept. You will need to confirm your password.
          </p>
          <input type="hidden" name="numberId" value={numberId} />
          <Field
            id="confirm-disconnect"
            name="confirm"
            label="Type DISCONNECT to confirm"
            required
            autoComplete="off"
          />
          <Button variant="danger" type="submit" disabled={disconnect.pending}>
            {disconnect.pending ? 'Disconnecting…' : 'Disconnect number'}
          </Button>
        </form>
      )}
      {disconnect.result && (
        <Alert tone={disconnect.result.ok ? 'success' : 'danger'}>
          {disconnect.result.message}
        </Alert>
      )}
      {disconnect.dialog}
    </div>
  );
}
