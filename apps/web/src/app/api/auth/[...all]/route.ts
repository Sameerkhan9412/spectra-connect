import { getRuntime } from '@/server/runtime';
import { SESSION_ABSOLUTE_MS } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * Better Auth endpoints (ADR-004). Better Auth validates the Origin of state-changing
 * requests against the configured base URL (CSRF, AUTH-008). Sessions also have a native
 * 12-hour sliding (idle) lifetime; the 7-day absolute cap (AUTH-009, 5b R3) is enforced here
 * so direct calls to /api/auth/* cannot use an over-age session.
 */
async function handle(req: Request): Promise<Response> {
  const rt = await getRuntime();
  if (req.headers.get('cookie')?.includes('session_token')) {
    const current = await rt.auth.api.getSession({ headers: req.headers }).catch(() => null);
    if (
      current &&
      Date.now() - new Date(current.session.createdAt).getTime() > SESSION_ABSOLUTE_MS
    ) {
      await rt.db.collection('session').deleteOne({ token: current.session.token });
      rt.log.info({ reason: 'session_absolute_limit' }, 'session expired by auth route guard');
      return Response.json(
        { code: 'SESSION_EXPIRED', message: 'Please sign in again' },
        { status: 401 },
      );
    }
  }
  return rt.auth.handler(req);
}

export const GET = handle;
export const POST = handle;
