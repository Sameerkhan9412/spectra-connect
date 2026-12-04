'use client';

import { useGuardedAction } from '@/components/guarded-action';
import { Alert, Button } from '@/components/ui';
import { cancelMyRecoveryAction } from '@/server/account-actions';

/** AUTH-012: shown while support has a two-factor reset open for this account. */
export function RecoveryNotice({
  status,
  effectiveAt,
}: {
  status: string | null;
  effectiveAt: string | null;
}) {
  // 6a-S02: cancelling needs the password (and code if available) again.
  const {
    result: state,
    pending,
    submit,
    dialog,
  } = useGuardedAction(() => cancelMyRecoveryAction());
  if (state?.ok || status === 'cancelled') {
    return <Alert tone="success">The reset request was cancelled. Nothing was changed.</Alert>;
  }
  if (!status) return null;
  return (
    <div role="alert" className="rounded-2xl border border-danger bg-danger-soft p-6 text-danger">
      <h2 className="font-semibold">A two-factor reset is open for your account</h2>
      <p className="mt-2 text-sm">
        {status === 'scheduled' && effectiveAt
          ? `Support approved a reset of your two-factor authentication. It takes effect at ${effectiveAt.slice(0, 16).replace('T', ' ')} UTC.`
          : 'Support received a request to reset your two-factor authentication. It needs a second approval before anything happens.'}{' '}
        If you did not ask for this, cancel it now and contact support.
      </p>
      <form action={submit} className="mt-3">
        <Button type="submit" variant="danger" disabled={pending}>
          Cancel the reset
        </Button>
      </form>
      {state && !state.ok && <p className="mt-2 text-sm">{state.message}</p>}
      {dialog}
    </div>
  );
}
