'use client';

import { useState, type FormEvent } from 'react';
import { Alert, Button, Card, Field } from '@/components/ui';
import { authClient } from '@/lib/auth-client';

/** AUTH-006: neutral response for any email. */
export default function ForgotPasswordPage() {
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    await authClient.requestPasswordReset({
      email: String(new FormData(e.currentTarget).get('email') ?? ''),
      redirectTo: '/reset-password',
    });
    setPending(false);
    setSent(true);
  }

  return (
    <Card>
      <h1 className="text-2xl font-bold">Reset your password</h1>
      {sent ? (
        <div className="mt-4 space-y-3">
          <Alert tone="success">
            If an account exists for this email, we have sent a reset link. It expires in 60
            minutes.
          </Alert>
          <a className="text-sm font-semibold text-brand" href="/login">
            Back to sign in
          </a>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="mt-6 space-y-4" noValidate>
          <Field id="email" name="email" type="email" label="Email" autoComplete="email" required />
          <Button type="submit" className="w-full" disabled={pending}>
            {pending ? 'Sending…' : 'Send reset link'}
          </Button>
        </form>
      )}
    </Card>
  );
}
