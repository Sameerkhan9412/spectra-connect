import { platformAuditLog } from '@spectra/core';
import { Card } from '@/components/ui';
import { adminRead, when } from '../data';

/** ADMIN-010: the platform audit log (actor, reason, redacted before/after). */
export default async function AuditPage() {
  const rows = await adminRead((rt) => platformAuditLog(rt.admin));
  return (
    <>
      <h1 className="text-2xl font-semibold">Platform audit log</h1>
      <Card>
        <ul className="space-y-2 text-sm">
          {rows.map((a) => (
            <li key={a.id} className="border-t border-border pt-2">
              <p>
                <strong>{a.action}</strong> · {when(a.at)} · {a.actor} · {a.target}
                {a.organizationId ? ` · organization ${a.organizationId}` : ''}
              </p>
              {a.reason && <p className="text-muted-foreground">Reason: {a.reason}</p>}
              {a.diff && (
                <p className="break-all text-xs text-muted-foreground">{JSON.stringify(a.diff)}</p>
              )}
            </li>
          ))}
          {rows.length === 0 && <li className="text-muted-foreground">No entries yet.</li>}
        </ul>
      </Card>
    </>
  );
}
