export const dynamic = 'force-dynamic';

/** Liveness (NFR-018): the process is up. No dependencies checked, no data returned. */
export function GET(): Response {
  return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
}
