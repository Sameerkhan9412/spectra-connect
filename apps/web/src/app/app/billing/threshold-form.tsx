'use client';

import { useActionState } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { setThresholdAction } from '@/server/billing-actions';

export function ThresholdForm({ current }: { current: string }) {
  const [state, action, pending] = useActionState(setThresholdAction, null);
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <div className="w-48">
        <Field
          id="threshold"
          name="threshold"
          label="Alert below (₹)"
          defaultValue={current}
          inputMode="decimal"
          required
        />
      </div>
      <Button type="submit" variant="secondary" disabled={pending}>
        {pending ? 'Saving…' : 'Save'}
      </Button>
      {state && <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert>}
    </form>
  );
}
