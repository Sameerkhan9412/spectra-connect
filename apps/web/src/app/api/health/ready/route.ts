import { ConfigError, loadServerConfig } from '@spectra/config';

export const dynamic = 'force-dynamic';

/**
 * Readiness (NFR-018). Phase 4 checks configuration only; database and Redis checks are
 * added with those connections in Phase 5. Never returns configuration values.
 */
export function GET(): Response {
  try {
    loadServerConfig();
    return Response.json(
      { status: 'ok', checks: { config: 'ok' } },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    const reason = err instanceof ConfigError ? 'invalid' : 'error';
    return Response.json(
      { status: 'unavailable', checks: { config: reason } },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
