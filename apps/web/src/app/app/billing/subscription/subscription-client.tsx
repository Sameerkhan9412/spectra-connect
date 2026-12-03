'use client';

import { useState } from 'react';
import { useGuardedAction } from '@/components/guarded-action';
import { Alert, Button, Field } from '@/components/ui';
import {
  cancelSubscriptionAction,
  startSubscriptionPaymentAction,
  type StartedPayment,
} from '@/server/billing-actions';
import { CheckoutFlow } from '../checkout-flow';

export function PaySubscription({ brandName }: { brandName: string }) {
  const [key] = useState(() => crypto.randomUUID());
  const [started, setStarted] = useState<StartedPayment | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (started)
    return (
      <div className="mt-3">
        <CheckoutFlow started={started} purpose="subscription" brandName={brandName} />
      </div>
    );
  return (
    <div className="mt-3 space-y-3">
      {error && <Alert tone="danger">{error}</Alert>}
      <Button
        disabled={pending}
        onClick={() => {
          setPending(true);
          void startSubscriptionPaymentAction(key).then((r) => {
            setPending(false);
            if (r.ok) setStarted(r.value);
            else setError(r.message);
          });
        }}
      >
        {pending ? 'Preparing…' : 'Continue to payment'}
      </Button>
    </div>
  );
}

/** Owner only; typed confirmation + re-auth. Effective at period end (SM-004, BILL-028). */
export function CancelSubscription() {
  const [open, setOpen] = useState(false);
  const cancel = useGuardedAction(cancelSubscriptionAction);
  return (
    <div className="mt-2 space-y-3">
      <p className="text-sm text-muted-foreground">
        Sending stops when the current period ends. Your wallet balance stays; unused credit is
        handled under the refund policy.
      </p>
      {!open ? (
        <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
          Cancel subscription…
        </Button>
      ) : (
        <form action={cancel.submit} className="space-y-3 rounded-xl border border-danger p-4">
          <Field
            id="confirm-cancel"
            name="confirm"
            label="Type CANCEL to confirm"
            required
            autoComplete="off"
          />
          <Button variant="danger" type="submit" disabled={cancel.pending}>
            {cancel.pending ? 'Cancelling…' : 'Cancel subscription'}
          </Button>
        </form>
      )}
      {cancel.result && (
        <Alert tone={cancel.result.ok ? 'success' : 'danger'}>{cancel.result.message}</Alert>
      )}
      {cancel.dialog}
    </div>
  );
}
