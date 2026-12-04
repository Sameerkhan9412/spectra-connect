import { myOpenMfaRecovery, runWithContext } from '@spectra/core';
import { redirect } from 'next/navigation';
import { BrandMark } from '@/components/icons';
import { Badge, Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext, getSessionInfo } from '@/server/session';
import { RecoveryNotice } from './recovery-notice';
import { ChangePassword, Sessions } from './security-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Account security' };

/** UX_SPEC §5.10 Account: sessions (AUTH-007), MFA (AUTH-004/005), password (AUTH-006/007). */
export default async function SecurityPage() {
  const session = await getSessionInfo();
  if (!session) redirect('/login?next=/account/security');
  const r = await getRequestContext();
  const rt = await getRuntime();
  const recovery =
    r.kind === 'anonymous' ? null : await runWithContext(r.ctx, () => myOpenMfaRecovery(rt.admin));
  return (
    <div className="flex min-h-screen flex-col">
      <header className="bg-header px-4 py-3 text-header-foreground">
        <div className="mx-auto flex max-w-3xl items-center justify-between">
          <span className="flex items-center gap-2 font-semibold">
            <BrandMark /> Account security
          </span>
          <a href="/app" className="text-sm text-header-muted hover:text-header-foreground">
            Back to app
          </a>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-3xl space-y-6 px-4 py-8">
        <h1 className="text-2xl font-bold">Account security</h1>
        {/* Always mounted, so its confirmation survives the refresh that follows a cancel. */}
        <RecoveryNotice
          status={recovery?.status ?? null}
          effectiveAt={recovery?.effectiveAt ?? null}
        />
        <Card>
          <h2 className="font-semibold">Profile</h2>
          <p className="mt-2 text-sm">
            {session.name} · {session.email}
          </p>
        </Card>
        <Card>
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-semibold">Two-factor authentication</h2>
            <Badge tone={session.twoFactorEnabled ? 'success' : 'warning'}>
              {session.twoFactorEnabled ? 'On' : 'Off'}
            </Badge>
          </div>
          {!session.twoFactorEnabled && (
            <a href="/mfa/setup" className="mt-3 inline-block text-sm font-semibold text-brand">
              Set up two-factor authentication
            </a>
          )}
        </Card>
        <Card>
          <h2 className="font-semibold">Change password</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Changing your password signs out all your other sessions.
          </p>
          <ChangePassword />
        </Card>
        <Card>
          <h2 className="font-semibold">Active sessions</h2>
          <Sessions />
        </Card>
      </main>
    </div>
  );
}
