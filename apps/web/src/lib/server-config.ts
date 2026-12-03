import 'server-only';
import { loadServerConfig, type ServerConfig } from '@spectra/config';

let cached: ServerConfig | undefined;

/** Validated server configuration (PLAT-003). Server-only: never import from client components. */
export function serverConfig(): ServerConfig {
  cached ??= loadServerConfig();
  return cached;
}
