'use client';

import { twoFactorClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';

/** Browser client for the Better Auth endpoints on the same origin. */
export const authClient = createAuthClient({
  plugins: [twoFactorClient()],
});
