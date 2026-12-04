'use server';

import { cancelMyMfaRecovery, runWithContext } from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { revalidatePath } from 'next/cache';
import type { ActionResult } from './actions';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

/** AUTH-012: the account owner stops a two-factor reset they did not ask for. */
export async function cancelMyRecoveryAction(): Promise<ActionResult> {
  const r = await getRequestContext();
  if (r.kind === 'anonymous') return { ok: false, code: 'UNAUTHENTICATED', message: 'Sign in' };
  const rt = await getRuntime();
  try {
    await runWithContext(r.ctx, () => cancelMyMfaRecovery(rt.admin));
    revalidatePath('/account/security');
    return { ok: true, message: 'The reset request was cancelled. Nothing was changed.' };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, code: err.code, message: err.message };
    rt.log.error({ err }, 'cancel recovery failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}
