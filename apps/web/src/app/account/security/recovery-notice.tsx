'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { cancelMyRecoveryAction } from '@/server/account-actions';
import type { ActionResult } from '@/server/actions';

/** AUTH-012: shown while support has a two-factor reset open for this account. */
export function RecoveryNotice({
  status,
  effectiveAt,
}: {
  status: string;
  effectiveAt: string | null;
}) {
  const [state, action, pending] = useActionState<ActionResult | null>(
    () => cancelMyRecoveryAction(),
    null,
  );
  if (state?.ok) return <Alert tone="success">{state.message}</Alert>;
  return (
    <div role="alert" className="rounded-2xl border border-danger bg-danger-soft p-6 text-danger">
      <h2 className="font-semibold">A two-factor reset is open for your account</h2>
      <p className="mt-2 text-sm">
        {status === 'scheduled' && effectiveAt
          ? `Support approved a reset of your two-factor authentication. It takes effect at ${effectiveAt.slice(0, 16).replace('T', ' ')} UTC.`
          : 'Support received a request to reset your two-factor authentication. It needs a second approval before anything happens.'}{' '}
        If you did not ask for this, cancel it now and contact support.
      </p>
      <form action={action} className="mt-3">
        <Button type="submit" variant="danger" disabled={pending}>
          Cancel the reset
        </Button>
      </form>
      {state && !state.ok && <p className="mt-2 text-sm">{state.message}</p>}
    </div>
  );
}
