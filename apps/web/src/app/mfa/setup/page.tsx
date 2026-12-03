import { redirect } from 'next/navigation';
import { BrandMark } from '@/components/icons';
import { getSessionInfo } from '@/server/session';
import { MfaSetup } from './mfa-setup';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Set up two-factor authentication' };

/** AUTH-004/005: TOTP enrolment (required for owners, admins, billing managers, developers). */
export default async function MfaSetupPage() {
  const session = await getSessionInfo();
  if (!session) redirect('/login?next=/mfa/setup');
  return (
    <div className="flex min-h-screen flex-col">
      <header className="bg-header px-4 py-3 text-header-foreground">
        <span className="flex items-center gap-2 font-semibold">
          <BrandMark /> Security setup
        </span>
      </header>
      <main id="main" className="chat-canvas flex flex-1 justify-center px-4 py-10">
        <div className="w-full max-w-lg">
          <MfaSetup alreadyEnabled={session.twoFactorEnabled} />
        </div>
      </main>
    </div>
  );
}
