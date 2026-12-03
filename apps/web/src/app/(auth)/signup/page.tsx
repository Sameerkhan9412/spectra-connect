'use client';

import { useState, type FormEvent } from 'react';
import { Alert, Button, Card, Field } from '@/components/ui';
import { authClient } from '@/lib/auth-client';

/** AUTH-001/002: sign up; the response is neutral whether or not the email exists. */
export default function SignUpPage() {
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const fd = new FormData(e.currentTarget);
    const password = String(fd.get('password') ?? '');
    if (password.length < 12) {
      setError('Use at least 12 characters for your password.');
      return;
    }
    setPending(true);
    const res = await authClient.signUp.email({
      name: String(fd.get('name') ?? ''),
      email: String(fd.get('email') ?? ''),
      password,
      callbackURL: '/verify-email',
    });
    setPending(false);
    if (res.error && res.error.status !== 422) {
      setError(
        res.error.status === 429
          ? 'Too many attempts. Please wait a minute.'
          : 'We could not create your account. Check the details and try again.',
      );
      return;
    }
    setDone(true);
  }

  return (
    <Card>
      <h1 className="text-2xl font-bold">Create your account</h1>
      {done ? (
        <div className="mt-4 space-y-3">
          <Alert tone="success">
            If this email can be used, we have sent a verification link to it.
          </Alert>
          <p className="text-sm text-muted-foreground">
            Open the link, then sign in. The link expires in 24 hours.
          </p>
          <a className="text-sm font-semibold text-brand" href="/login">
            Go to sign in
          </a>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="mt-6 space-y-4" noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <Field id="name" name="name" label="Your name" autoComplete="name" required />
          <Field
            id="email"
            name="email"
            type="email"
            label="Work email"
            autoComplete="email"
            required
          />
          <Field
            id="password"
            name="password"
            type="password"
            label="Password"
            autoComplete="new-password"
            hint="At least 12 characters. A short phrase works well."
            required
            minLength={12}
          />
          <Button type="submit" className="w-full" disabled={pending}>
            {pending ? 'Creating account…' : 'Create account'}
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            Already have an account?{' '}
            <a className="font-semibold text-brand" href="/login">
              Sign in
            </a>
          </p>
        </form>
      )}
    </Card>
  );
}
