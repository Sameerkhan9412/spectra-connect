'use client';

import { useActionState, useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { reauthenticateAction, type ActionResult } from '@/server/actions';

/** AUTH-010 re-authentication dialog (password + authenticator code). */
export function ReauthDialog({
  open,
  onDone,
  onCancel,
}: {
  open: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // Unique per dialog: a page with several guarded forms has several dialogs, and shared IDs
  // would point the open dialog's labels at a hidden dialog's fields.
  const uid = useId();
  const [state, action, pending] = useActionState(reauthenticateAction, null);
  useEffect(() => {
    if (open && !ref.current?.open) ref.current?.showModal();
    if (!open && ref.current?.open) ref.current.close();
  }, [open]);
  useEffect(() => {
    if (state?.ok) onDone();
  }, [state, onDone]);
  return (
    <dialog
      ref={ref}
      onCancel={onCancel}
      aria-labelledby={`${uid}-title`}
      className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 text-foreground backdrop:bg-black/40"
    >
      <h2 id={`${uid}-title`} className="text-lg font-semibold">
        Confirm it&apos;s you
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        This action needs your password and, if enabled, a code from your authenticator app.
      </p>
      <form action={action} className="mt-4 space-y-3">
        {state && !state.ok && <Alert tone="danger">{state.message}</Alert>}
        <Field
          id={`${uid}-password`}
          name="password"
          type="password"
          label="Password"
          autoComplete="current-password"
          required
        />
        <Field
          id={`${uid}-code`}
          name="code"
          label="Authenticator code"
          autoComplete="one-time-code"
          inputMode="numeric"
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? 'Checking…' : 'Confirm'}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

/** Runs a server action; on REAUTH_REQUIRED it asks for re-authentication and retries. */
export function useGuardedAction(
  fn: (prev: ActionResult | null, fd: FormData) => Promise<ActionResult>,
) {
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, setPending] = useState(false);
  const [reauth, setReauth] = useState<FormData | null>(null);
  async function submit(fd: FormData) {
    setPending(true);
    const res = (await fn(null, fd)) as ActionResult | undefined;
    setPending(false);
    if (!res) return; // the action redirected
    if (!res.ok && res.code === 'REAUTH_REQUIRED') {
      setReauth(fd);
      return;
    }
    setResult(res);
  }
  const dialog = (
    <ReauthDialog
      open={reauth !== null}
      onCancel={() => setReauth(null)}
      onDone={() => {
        const fd = reauth;
        setReauth(null);
        if (fd) void submit(fd);
      }}
    />
  );
  return { result, pending, submit, dialog };
}
