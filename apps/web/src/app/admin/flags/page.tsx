import { listFlags } from '@spectra/core';
import { Badge, Card, Field, Select } from '@/components/ui';
import { inr } from '@/lib/money';
import { flagAction } from '@/server/admin-actions';
import { AdminForm, TextArea } from '../admin-form';
import { adminRead, when } from '../data';

/** ADMIN-005 / PLAT-002: plans and feature flags (organization > plan > global > on). */
export default async function FlagsPage() {
  const data = await adminRead((rt) => listFlags(rt.admin));
  return (
    <>
      <h1 className="text-2xl font-semibold">Plans and feature flags</h1>
      <Card>
        <h2 className="mb-3 font-semibold">Plans</h2>
        <ul className="space-y-1 text-sm">
          {data.plans.map((p) => (
            <li key={`${p.code}:${p.version}`}>
              <strong>{p.name}</strong> ({p.code} v{p.version}) · {inr(p.pricePaise)}/month ·
              contacts {p.quotas.contacts} · users {p.quotas.users} · numbers {p.quotas.numbers} ·{' '}
              {p.status}
              {p.provisional && <Badge tone="warning">provisional</Badge>}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">
          Plan prices and quotas are PROVISIONAL until the owner confirms them.
        </p>
      </Card>
      <Card>
        <h2 className="mb-3 font-semibold">Overrides</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          Every feature is on unless switched off here. Flags never grant permissions.
        </p>
        {data.flags.length === 0 ? (
          <p className="text-sm text-muted-foreground">No overrides.</p>
        ) : (
          <ul className="mb-4 space-y-1 text-sm">
            {data.flags.map((f) => (
              <li key={f.id}>
                {f.label} · {f.scope}
                {f.refId ? ` ${f.refId}` : ''} ·{' '}
                <Badge tone={f.enabled ? 'success' : 'danger'}>{f.enabled ? 'on' : 'off'}</Badge> ·{' '}
                {when(f.updatedAt)}
              </li>
            ))}
          </ul>
        )}
        <div className="max-w-md">
          <AdminForm action={flagAction} submitLabel="Save override">
            <Select id="flag-key" name="key" label="Feature">
              {data.known.map((k) => (
                <option key={k.key} value={k.key}>
                  {k.label}
                </option>
              ))}
            </Select>
            <Select id="flag-scope" name="scope" label="Applies to">
              <option value="global">Everyone</option>
              <option value="plan">A plan</option>
              <option value="org">One organization</option>
            </Select>
            <Field
              id="flag-ref"
              name="refId"
              label="Plan code or organization ID"
              hint="Leave empty for everyone"
            />
            <Select id="flag-enabled" name="enabled" label="Setting">
              <option value="off">Off</option>
              <option value="on">On</option>
              <option value="clear">Remove override</option>
            </Select>
            <TextArea id="flag-reason" name="reason" label="Reason" required />
          </AdminForm>
        </div>
      </Card>
    </>
  );
}
