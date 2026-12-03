import { AppError } from '@spectra/shared-types';
import { Types, type Aggregate, type Query, type Schema } from 'mongoose';
import { currentContext } from './context';

/**
 * Tenant isolation guard (TEN-007, LLD §3; review findings AR-10, RC-04, 5a F1–F5).
 * Registered on every tenant-owned schema. Every query, update, aggregate, insert, save
 * and bulk write must carry `organizationId` as an equality match with the tenant in the
 * AsyncLocalStorage context; updates may never touch `organizationId`. The cross-tenant
 * escape hatch is limited to MFA-verified platform admins and allow-listed system jobs,
 * and is refused unless an audit observer is registered.
 * Native driver access (`Model.collection`, `conn.db`, `watch`) is banned by lint outside
 * the database package.
 */

/** System jobs allowed to bypass tenant scoping (code-reviewed list). */
export const CROSS_TENANT_SYSTEM_JOBS: ReadonlySet<string> = new Set([
  'tenant-resolution',
  'membership-directory',
  'outbox-dispatcher',
  'scheduler',
  'reconciliation',
  'retention',
  'erasure-propagation',
  'webhook-processor', // WA-008: resolves the tenant from stored number/account mappings
]);

/** Global, read-only reference collections that tenant pipelines may $lookup into. */
const GLOBAL_LOOKUP_ALLOW = new Set([
  'pricing_versions',
  'plans',
  'provider_limits',
  'feature_flags',
]);

type CrossTenantObserver = (info: { model: string; reason: string; actor: string }) => void;
// Process-wide (see context.ts): all bundled copies of this module share one observer.
const OBSERVER_KEY = Symbol.for('spectra.core.crossTenantObserver');
const shared = globalThis as unknown as Record<symbol, CrossTenantObserver | undefined>;

/** Registers the mandatory audit hook for cross-tenant access (refused while unset). */
export function onCrossTenantAccess(fn: CrossTenantObserver | undefined): void {
  shared[OBSERVER_KEY] = fn;
}

export class TenantScopeError extends AppError {
  constructor(model: string, reason: string) {
    super('INTERNAL', `Tenant scope violation on ${model}: ${reason}`, { model });
    this.name = 'TenantScopeError';
  }
}

const COLLECTIONS_KEY = Symbol.for('spectra.core.tenantCollections');
const registry = globalThis as unknown as Record<symbol, Set<string> | undefined>;
if (!registry[COLLECTIONS_KEY]) {
  Object.defineProperty(globalThis, COLLECTIONS_KEY, {
    value: new Set<string>(),
    writable: false,
    configurable: false,
    enumerable: false,
  });
}
const tenantCollections: Set<string> = registry[COLLECTIONS_KEY]!;

function crossTenantAllowed(model: string, reason: unknown): boolean {
  if (typeof reason !== 'string' || reason.length === 0) return false;
  const ctx = currentContext();
  const observer = shared[OBSERVER_KEY];
  if (!ctx || !observer) return false;
  const { actor } = ctx;
  const allowed =
    (actor.kind === 'platform_admin' && actor.mfaVerified) ||
    (actor.kind === 'system' && CROSS_TENANT_SYSTEM_JOBS.has(actor.job));
  if (allowed) {
    observer({
      model,
      reason,
      actor: actor.kind === 'system' ? `system:${actor.job}` : `platform_admin:${actor.userId}`,
    });
  }
  return allowed;
}

function expectedOrg(model: string): Types.ObjectId {
  const org = currentContext()?.tenant?.organizationId;
  if (!org) throw new TenantScopeError(model, 'no tenant in context');
  return org;
}

function sameId(value: unknown, expected: Types.ObjectId): boolean {
  if (value instanceof Types.ObjectId) return value.equals(expected);
  if (typeof value === 'string') return Types.ObjectId.isValid(value) && expected.equals(value);
  return false;
}

/** organizationId must be a plain equality (or {$eq}) on the context tenant. */
function assertFilterScoped(model: string, filter: Record<string, unknown> | undefined): void {
  const expected = expectedOrg(model);
  const raw = filter?.organizationId;
  if (raw === undefined) throw new TenantScopeError(model, 'filter lacks organizationId');
  if (sameId(raw, expected)) return;
  if (raw && typeof raw === 'object' && !(raw instanceof Types.ObjectId)) {
    const keys = Object.keys(raw);
    if (keys.length === 1 && keys[0] === '$eq' && sameId((raw as { $eq: unknown }).$eq, expected))
      return;
    throw new TenantScopeError(model, 'organizationId must be an equality match');
  }
  throw new TenantScopeError(model, 'organizationId does not match the tenant context');
}

function assertDocScoped(model: string, doc: { organizationId?: unknown } | undefined): void {
  const expected = expectedOrg(model);
  if (!doc || !sameId(doc.organizationId, expected)) {
    throw new TenantScopeError(model, 'document organizationId does not match the tenant context');
  }
}

const touchesOrgId = (path: string) =>
  path === 'organizationId' || path.startsWith('organizationId.');

/** Updates may never modify organizationId (any operator, incl. $rename targets); no pipeline updates. */
function assertUpdateSafe(model: string, update: unknown): void {
  if (update === null || update === undefined) return;
  if (Array.isArray(update)) throw new TenantScopeError(model, 'pipeline updates are not allowed');
  for (const [key, value] of Object.entries(update as Record<string, unknown>)) {
    if (!key.startsWith('$')) {
      if (touchesOrgId(key)) throw new TenantScopeError(model, 'organizationId cannot be updated');
      continue;
    }
    if (value && typeof value === 'object') {
      for (const [path, target] of Object.entries(value as Record<string, unknown>)) {
        if (
          touchesOrgId(path) ||
          (key === '$rename' && typeof target === 'string' && touchesOrgId(target))
        ) {
          throw new TenantScopeError(model, 'organizationId cannot be updated');
        }
      }
    }
  }
}

function assertPipelineScoped(
  model: string,
  pipeline: Record<string, unknown>[],
  requireMatch = true,
): void {
  const first = pipeline[0];
  if (requireMatch) {
    if (!first || !('$match' in first))
      throw new TenantScopeError(model, 'pipeline must start with a tenant $match');
    assertFilterScoped(model, first.$match as Record<string, unknown>);
  }
  for (const stage of pipeline) {
    if ('$merge' in stage || '$out' in stage)
      throw new TenantScopeError(model, '$merge/$out not allowed');
    if ('$unionWith' in stage || '$graphLookup' in stage) {
      throw new TenantScopeError(model, '$unionWith/$graphLookup not allowed on tenant models');
    }
    if ('$facet' in stage) {
      for (const sub of Object.values(stage.$facet as Record<string, Record<string, unknown>[]>)) {
        assertPipelineScoped(model, sub, false);
      }
    }
    if ('$lookup' in stage) {
      const lookup = stage.$lookup as { from?: string; pipeline?: Record<string, unknown>[] };
      const from = lookup.from ?? '';
      if (GLOBAL_LOOKUP_ALLOW.has(from)) {
        if (lookup.pipeline) assertPipelineScoped(model, lookup.pipeline, false);
        continue;
      }
      if (!tenantCollections.has(from))
        throw new TenantScopeError(model, `$lookup into "${from}" is not allowed`);
      // Sub-pipelines are walked fully: tenant $match first, then every nested stage (F3).
      assertPipelineScoped(model, lookup.pipeline ?? [], true);
    }
  }
}

const QUERY_OPS = [
  'countDocuments',
  'deleteMany',
  'deleteOne',
  'distinct',
  'estimatedDocumentCount',
  'find',
  'findOne',
  'findOneAndDelete',
  'findOneAndReplace',
  'findOneAndUpdate',
  'replaceOne',
  'updateMany',
  'updateOne',
] as const;

const REPLACE_OPS = new Set(['replaceOne', 'findOneAndReplace']);

export function tenantGuardPlugin(
  schema: Schema,
  opts: { modelName: string; collectionName: string },
): void {
  const model = opts.modelName;
  tenantCollections.add(opts.collectionName);

  function guardQuery(this: Query<unknown, unknown>): void {
    const options = this.getOptions() as { crossTenant?: unknown };
    if (crossTenantAllowed(model, options.crossTenant)) return;
    const op = (this as unknown as { op?: string }).op ?? '';
    if (op === 'estimatedDocumentCount')
      throw new TenantScopeError(model, 'estimatedDocumentCount is unscoped');
    const mongooseOptions = (this as unknown as { _mongooseOptions?: { populate?: unknown } })
      ._mongooseOptions;
    if (mongooseOptions?.populate) throw new TenantScopeError(model, 'populate is disabled');
    assertFilterScoped(model, this.getFilter());
    const update = this.getUpdate();
    if (REPLACE_OPS.has(op)) assertDocScoped(model, update as { organizationId?: unknown });
    else assertUpdateSafe(model, update);
  }
  for (const op of QUERY_OPS) schema.pre(op as 'find', guardQuery);

  schema.pre('aggregate', function (this: Aggregate<unknown>) {
    const options = this.options as { crossTenant?: unknown };
    if (crossTenantAllowed(model, options.crossTenant)) return;
    assertPipelineScoped(model, this.pipeline() as unknown as Record<string, unknown>[]);
  });

  schema.pre('validate', function () {
    if (crossTenantAllowed(model, (this.$locals as { crossTenant?: unknown }).crossTenant)) return;
    assertDocScoped(model, this as unknown as { organizationId?: unknown });
  });

  schema.pre('insertMany', function (this: unknown, ...args: unknown[]) {
    const docs = args.find((a) => Array.isArray(a)) as { organizationId?: unknown }[] | undefined;
    for (const d of docs ?? []) assertDocScoped(model, d);
  });

  schema.pre('bulkWrite', function (this: unknown, ...args: unknown[]) {
    const ops = (args.find((a) => Array.isArray(a)) ?? []) as Record<
      string,
      Record<string, unknown>
    >[];
    for (const op of ops) {
      const [kind, body] = Object.entries(op)[0] ?? [];
      if (!kind || !body) throw new TenantScopeError(model, 'malformed bulkWrite operation');
      if (kind === 'insertOne') {
        assertDocScoped(model, body.document as { organizationId?: unknown });
        continue;
      }
      assertFilterScoped(model, body.filter as Record<string, unknown>);
      if (kind === 'replaceOne')
        assertDocScoped(model, body.replacement as { organizationId?: unknown });
      if (kind === 'updateOne' || kind === 'updateMany') assertUpdateSafe(model, body.update);
    }
  });
}
