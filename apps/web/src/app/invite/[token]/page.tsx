import { BrandMark } from '@/components/icons';
import { Card } from '@/components/ui';
import { getSessionInfo } from '@/server/session';
import { AcceptForm } from './accept-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Join a team', robots: { index: false } };

/** TEN-003: accept an invitation (must be signed in with the invited, verified email). */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const session = await getSessionInfo();
  const next = encodeURIComponent(`/invite/${token}`);
  return (
    <div className="flex min-h-screen flex-col">
      <header className="bg-header px-4 py-3 text-header-foreground">
        <span className="flex items-center gap-2 font-semibold">
          <BrandMark /> Team invitation
        </span>
      </header>
      <main id="main" className="chat-canvas flex flex-1 justify-center px-4 py-10">
        <div className="w-full max-w-md">
          <Card>
            <h1 className="text-2xl font-bold">You&apos;ve been invited</h1>
            {session ? (
              <>
                <p className="mt-2 text-sm text-muted-foreground">
                  You are signed in as <strong>{session.email}</strong>. The invitation must have
                  been sent to this address.
                </p>
                <AcceptForm token={token} />
              </>
            ) : (
              <div className="mt-4 space-y-3 text-sm">
                <p className="text-muted-foreground">
                  Sign in, or create an account with the email address the invitation was sent to.
                </p>
                <div className="flex gap-3">
                  <a
                    className="rounded-lg bg-brand px-4 py-2.5 font-semibold text-brand-foreground"
                    href={`/login?next=${next}`}
                  >
                    Sign in
                  </a>
                  <a
                    className="rounded-lg border border-border bg-surface px-4 py-2.5 font-semibold"
                    href="/signup"
                  >
                    Create account
                  </a>
                </div>
              </div>
            )}
          </Card>
        </div>
      </main>
    </div>
  );
}
