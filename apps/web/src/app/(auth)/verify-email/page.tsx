import { Alert, Card } from '@/components/ui';

export const metadata = { title: 'Email verified' };

/** Landing page after the verification link (Better Auth redirects here, AUTH-001). */
export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  return (
    <Card>
      <h1 className="text-2xl font-bold">{error ? 'Link not valid' : 'Email verified'}</h1>
      <div className="mt-4 space-y-3">
        {error ? (
          <Alert tone="danger">
            This verification link is invalid or has expired. Sign in to request a new one.
          </Alert>
        ) : (
          <Alert tone="success">Thanks! Your email address is verified.</Alert>
        )}
        <a className="text-sm font-semibold text-brand" href="/login?verified=1">
          Continue to sign in
        </a>
      </div>
    </Card>
  );
}
