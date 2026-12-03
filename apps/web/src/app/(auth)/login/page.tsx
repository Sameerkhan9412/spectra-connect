'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Alert, Button, Card, Field } from '@/components/ui';
import { authClient } from '@/lib/auth-client';

function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\'))
    return '/app';
  return value;
}

/** AUTH-003/004: password step, then a TOTP (or recovery code) step when 2FA is on. */
function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get('next'));
  const [step, setStep] = useState<'password' | 'totp'>('password');
  const [useBackup, setUseBackup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);
    const fd = new FormData(e.currentTarget);
    const res = await authClient.signIn.email({
      email: String(fd.get('email') ?? ''),
      password: String(fd.get('password') ?? ''),
    });
    setPending(false);
    if (res.error) {
      if (res.error.status === 403)
        setError('Please verify your email address first. Check your inbox for the link.');
      else if (res.error.status === 429)
        setError('Too many sign-in attempts. Please try again later.');
      else setError('Email or password is incorrect.');
      return;
    }
    if ((res.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
      setStep('totp');
      return;
    }
    router.replace(next);
    router.refresh();
  }

  async function onCode(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);
    const code = String(new FormData(e.currentTarget).get('code') ?? '').trim();
    const res = useBackup
      ? await authClient.twoFactor.verifyBackupCode({ code })
      : await authClient.twoFactor.verifyTotp({ code });
    setPending(false);
    if (res.error) {
      setError(
        res.error.status === 429
          ? 'Too many attempts. Please wait and try again.'
          : 'That code is not valid. Try again.',
      );
      return;
    }
    router.replace(next);
    router.refresh();
  }

  return (
    <Card>
      <h1 className="text-2xl font-bold">
        {step === 'password' ? 'Sign in' : 'Two-factor verification'}
      </h1>
      {params.get('verified') && step === 'password' && (
        <div className="mt-4">
          <Alert tone="success">Your email is verified. You can sign in now.</Alert>
        </div>
      )}
      {step === 'password' ? (
        <form onSubmit={onPassword} className="mt-6 space-y-4" noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <Field id="email" name="email" type="email" label="Email" autoComplete="email" required />
          <Field
            id="password"
            name="password"
            type="password"
            label="Password"
            autoComplete="current-password"
            required
          />
          <div className="flex justify-end text-sm">
            <a className="font-semibold text-brand" href="/forgot-password">
              Forgot password?
            </a>
          </div>
          <Button type="submit" className="w-full" disabled={pending}>
            {pending ? 'Signing in…' : 'Sign in'}
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            New here?{' '}
            <a className="font-semibold text-brand" href="/signup">
              Create an account
            </a>
          </p>
        </form>
      ) : (
        <form onSubmit={onCode} className="mt-6 space-y-4" noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <Field
            id="code"
            name="code"
            label={useBackup ? 'Recovery code' : '6-digit code from your authenticator app'}
            autoComplete="one-time-code"
            inputMode={useBackup ? 'text' : 'numeric'}
            required
          />
          <Button type="submit" className="w-full" disabled={pending}>
            {pending ? 'Checking…' : 'Verify'}
          </Button>
          <button
            type="button"
            className="w-full text-sm font-semibold text-brand"
            onClick={() => setUseBackup((v) => !v)}
          >
            {useBackup ? 'Use authenticator code instead' : 'Use a recovery code'}
          </button>
        </form>
      )}
    </Card>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
