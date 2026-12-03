'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Alert, Button, Card, Field } from '@/components/ui';
import { authClient } from '@/lib/auth-client';

function ResetForm() {
  const token = useSearchParams().get('token') ?? '';
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const fd = new FormData(e.currentTarget);
    const newPassword = String(fd.get('password') ?? '');
    if (newPassword.length < 12) return setError('Use at least 12 characters.');
    if (newPassword !== String(fd.get('confirm') ?? ''))
      return setError('The passwords do not match.');
    setPending(true);
    const res = await authClient.resetPassword({ newPassword, token });
    setPending(false);
    if (res.error) return setError('This reset link is invalid or has expired. Request a new one.');
    setDone(true);
  }

  if (!token) {
    return (
      <Alert tone="danger">
        This reset link is incomplete. Request a new one from the sign-in page.
      </Alert>
    );
  }
  return done ? (
    <div className="space-y-3">
      <Alert tone="success">Your password was changed. All other sessions were signed out.</Alert>
      <a className="text-sm font-semibold text-brand" href="/login">
        Sign in
      </a>
    </div>
  ) : (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      {error && <Alert tone="danger">{error}</Alert>}
      <Field
        id="password"
        name="password"
        type="password"
        label="New password"
        autoComplete="new-password"
        hint="At least 12 characters."
        required
      />
      <Field
        id="confirm"
        name="confirm"
        type="password"
        label="Confirm new password"
        autoComplete="new-password"
        required
      />
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? 'Saving…' : 'Set new password'}
      </Button>
    </form>
  );
}

export default function ResetPasswordPage() {
  return (
    <Card>
      <h1 className="mb-6 text-2xl font-bold">Choose a new password</h1>
      <Suspense>
        <ResetForm />
      </Suspense>
    </Card>
  );
}
