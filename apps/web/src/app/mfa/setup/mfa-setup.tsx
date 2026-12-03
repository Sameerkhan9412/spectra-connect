'use client';

import QRCode from 'qrcode';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Alert, Button, Card, Field } from '@/components/ui';
import { authClient } from '@/lib/auth-client';
import { completeMfaSetupAction } from '@/server/actions';

type Step = 'password' | 'scan' | 'codes';

export function MfaSetup({ alreadyEnabled }: { alreadyEnabled: boolean }) {
  const router = useRouter();
  const [step, setStep] = useState<Step>('password');
  const [qr, setQr] = useState<string | null>(null);
  const [secret, setSecret] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  if (alreadyEnabled && step === 'password') {
    return (
      <Card>
        <h1 className="text-2xl font-bold">Two-factor authentication is on</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          You can manage it from Account security.
        </p>
        <Button className="mt-6" onClick={() => router.push('/app')}>
          Continue
        </Button>
      </Card>
    );
  }

  async function onPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);
    const res = await authClient.twoFactor.enable({
      password: String(new FormData(e.currentTarget).get('password') ?? ''),
    });
    setPending(false);
    if (res.error || !res.data || !('totpURI' in res.data)) {
      setError('That password is not correct.');
      return;
    }
    const uri = res.data.totpURI;
    setSecret(new URL(uri).searchParams.get('secret') ?? '');
    setCodes(res.data.backupCodes);
    setQr(await QRCode.toDataURL(uri, { margin: 1, width: 208 }));
    setStep('scan');
  }

  async function onVerify(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);
    const res = await authClient.twoFactor.verifyTotp({
      code: String(new FormData(e.currentTarget).get('code') ?? '').trim(),
    });
    setPending(false);
    if (res.error) {
      setError('That code is not valid. Check the time on your phone and try again.');
      return;
    }
    // 5b R6: revoke every other session now that two-factor authentication is on.
    await completeMfaSetupAction();
    setStep('codes');
  }

  return (
    <Card>
      <p className="text-xs font-semibold uppercase tracking-wide text-brand">
        Step {step === 'password' ? 1 : step === 'scan' ? 2 : 3} of 3
      </p>
      <h1 className="mt-1 text-2xl font-bold">Set up two-factor authentication</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Your role requires a second step at sign-in. You need an authenticator app on your phone.
      </p>
      {error && (
        <div className="mt-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}

      {step === 'password' && (
        <form onSubmit={onPassword} className="mt-6 space-y-4">
          <Field
            id="password"
            name="password"
            type="password"
            label="Confirm your password"
            autoComplete="current-password"
            required
          />
          <Button type="submit" disabled={pending}>
            {pending ? 'Checking…' : 'Continue'}
          </Button>
        </form>
      )}

      {step === 'scan' && (
        <form onSubmit={onVerify} className="mt-6 space-y-4">
          <div className="flex flex-col items-center gap-3 rounded-xl bg-surface-muted p-4 sm:flex-row sm:items-start">
            {qr && (
              // eslint-disable-next-line @next/next/no-img-element -- local data URL
              <img
                src={qr}
                alt="QR code to add this account to your authenticator app"
                width={208}
                height={208}
                className="rounded-lg bg-white p-1"
              />
            )}
            <div className="text-sm">
              <p className="font-medium">Scan the QR code, or enter this key manually:</p>
              <code
                data-testid="totp-secret"
                className="mt-2 block break-all rounded-md bg-surface px-2 py-1 font-mono text-xs"
              >
                {secret}
              </code>
            </div>
          </div>
          <Field
            id="code"
            name="code"
            label="6-digit code from the app"
            autoComplete="one-time-code"
            inputMode="numeric"
            required
          />
          <Button type="submit" disabled={pending}>
            {pending ? 'Verifying…' : 'Verify and turn on'}
          </Button>
        </form>
      )}

      {step === 'codes' && (
        <div className="mt-6 space-y-4">
          <Alert tone="warning">
            Save these recovery codes now. Each works once if you lose your phone. They will not be
            shown again.
          </Alert>
          <ul
            aria-label="Recovery codes"
            className="grid grid-cols-2 gap-2 rounded-xl bg-surface-muted p-4 font-mono text-sm"
          >
            {codes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              type="button"
              onClick={() => void navigator.clipboard?.writeText(codes.join('\n'))}
            >
              Copy codes
            </Button>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={saved}
              onChange={(e) => setSaved(e.target.checked)}
              className="size-4 accent-[var(--brand)]"
            />
            I have saved my recovery codes
          </label>
          <Button
            disabled={!saved}
            onClick={() => {
              router.replace('/app');
              router.refresh();
            }}
          >
            Finish
          </Button>
        </div>
      )}
    </Card>
  );
}
