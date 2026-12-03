import { getRuntime } from '@/server/runtime';

export const dynamic = 'force-dynamic';

/**
 * Better Auth endpoints (ADR-004). Better Auth validates the Origin of state-changing
 * requests against the configured base URL (CSRF, AUTH-008).
 */
async function handle(req: Request): Promise<Response> {
  const { auth } = await getRuntime();
  return auth.handler(req);
}

export const GET = handle;
export const POST = handle;
