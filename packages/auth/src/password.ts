import { hash, verify } from '@node-rs/argon2';

/**
 * argon2id password hashing (AUTH-002, LLD §13). Parameters follow the OWASP baseline
 * (19 MiB memory, 2 iterations, parallelism 1); tune in Phase 8 with measurements.
 * The plaintext is never logged or stored.
 */
const ARGON2ID = 2; // Algorithm.Argon2id (const enum; numeric value used for isolatedModules)

const PARAMS = {
  algorithm: ARGON2ID,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export function hashPassword(password: string): Promise<string> {
  return hash(password, PARAMS);
}

export async function verifyPassword(data: { hash: string; password: string }): Promise<boolean> {
  try {
    return await verify(data.hash, data.password);
  } catch {
    // Malformed or non-argon2 hash: treat as a failed verification, never throw details.
    return false;
  }
}
