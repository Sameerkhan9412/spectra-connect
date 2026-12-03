import { trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import type { Connection, Types } from 'mongoose';
import { FEATURE_FLAGS, registerAdminModels, type FeatureFlagKey } from './models';

/**
 * Server-side feature flags (PLAT-002). Precedence: organization > plan > global > default (on).
 * Flags switch features off or back on; they never grant a permission (authorization runs first).
 */
export async function featureEnabled(
  conn: Connection,
  key: FeatureFlagKey,
  organizationId: Types.ObjectId,
  planCode?: string,
): Promise<boolean> {
  const { FeatureFlag } = registerAdminModels(conn);
  const refs = [organizationId.toString(), ...(planCode ? [planCode] : []), ''];
  const rows = (
    await FeatureFlag.find({ key, refId: trusted({ $in: refs }) as unknown as string }).lean()
  ).filter(
    (r) =>
      (r.scope === 'org' && r.refId === organizationId.toString()) ||
      (r.scope === 'plan' && r.refId === planCode) ||
      (r.scope === 'global' && r.refId === ''),
  );
  const pick = (scope: string) => rows.find((r) => r.scope === scope);
  const hit = pick('org') ?? pick('plan') ?? pick('global');
  return hit ? hit.enabled : true;
}

export async function assertFeature(
  conn: Connection,
  key: FeatureFlagKey,
  organizationId: Types.ObjectId,
  planCode?: string,
): Promise<void> {
  if (!(await featureEnabled(conn, key, organizationId, planCode))) {
    throw new AppError(
      'FORBIDDEN',
      `${FEATURE_FLAGS[key]} are turned off for your organization. Contact support.`,
      { feature: key },
    );
  }
}
