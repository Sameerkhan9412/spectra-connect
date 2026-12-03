import { redirect } from 'next/navigation';
import { BrandMark } from '@/components/icons';
import { getRequestContext } from '@/server/session';
import { OnboardingForm } from './onboarding-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Set up your organization' };

/** J1 / TEN-001: create the first organization. */
export default async function OnboardingPage() {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') redirect('/login?next=/onboarding');
  if (r.kind !== 'no-organization') redirect('/app');
  return (
    <div className="flex min-h-screen flex-col">
      <header className="bg-header px-4 py-3 text-header-foreground">
        <span className="flex items-center gap-2 font-semibold">
          <BrandMark /> Welcome, {r.session.name}
        </span>
      </header>
      <main id="main" className="chat-canvas flex flex-1 justify-center px-4 py-10">
        <div className="w-full max-w-lg">
          <OnboardingForm defaultEmail={r.session.email} />
        </div>
      </main>
    </div>
  );
}
