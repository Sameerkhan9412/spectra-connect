export function loadLocalEnv(env?: NodeJS.ProcessEnv): string | null;
export const CHECK_ENV_FILES: { dev: string; test: string };
export function loadCheckEnv(target: 'dev' | 'test', env?: NodeJS.ProcessEnv): string | null;
