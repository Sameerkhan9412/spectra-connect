import type { ClientSession } from 'mongoose';
import type { Actor, RequestContext } from './context';
import type { CoreModels } from './models';

export interface AuditEvent {
  action: string;
  target: { kind: string; id: string };
  /** Field names and non-personal values only (DATA_MODEL §7 audit_logs.diff). */
  diff?: Record<string, unknown>;
  reason?: string;
}

function actorRef(actor: Actor): { type: string; id: string } {
  return actor.kind === 'system'
    ? { type: 'system', id: actor.job }
    : { type: actor.kind, id: actor.userId };
}

/** Appends an org-scoped audit event inside the caller's transaction (AUDIT-001). */
export async function recordAudit(
  models: CoreModels,
  ctx: RequestContext,
  event: AuditEvent,
  session: ClientSession,
  now: Date,
): Promise<void> {
  if (!ctx.tenant) throw new Error('recordAudit requires a tenant context');
  await models.AuditLog.create(
    [
      {
        organizationId: ctx.tenant.organizationId,
        actor: actorRef(ctx.actor),
        action: event.action,
        target: event.target,
        ...(event.diff ? { diff: event.diff } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        correlationId: ctx.correlationId,
        ...(ctx.ip ? { ip: ctx.ip } : {}),
        ...(ctx.userAgent ? { userAgent: ctx.userAgent.slice(0, 300) } : {}),
        at: now,
      },
    ],
    { session },
  );
}
