/**
 * Runs once when the Next.js server starts: validate configuration and fail fast
 * (PLAT-003). Values are never printed, only variable names and rule messages.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { loadServerConfig } = await import('@spectra/config');
    loadServerConfig();
  }
}
