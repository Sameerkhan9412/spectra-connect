import { decide, listCustomFields, listGroups, listSegments, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { CustomFieldForms, GroupForm, SegmentBuilder } from './organize-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Groups, segments and fields' };

/** CRM-006/007: groups, segments and custom field definitions. */
export default async function OrganizePage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const role = r.ctx.tenant!.role;
  if (decide(role, 'contacts.edit').kind !== 'allow') redirect('/app/contacts');
  const rt = await getRuntime();
  const [groups, segments, fields] = await runWithContext(r.ctx, () =>
    Promise.all([
      listGroups(rt.contacts),
      listSegments(rt.contacts),
      listCustomFields(rt.contacts),
    ]),
  );
  const canDeleteFields = decide(role, 'custom_fields.delete').kind === 'allow';
  return (
    <div className="space-y-6">
      <Link href="/app/contacts" className="text-sm font-semibold text-brand">
        ← All contacts
      </Link>
      <h1 className="text-2xl font-bold">Groups, segments and fields</h1>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2 className="font-semibold">Groups</h2>
          <p className="mt-1 text-sm text-muted-foreground">Static lists of contacts.</p>
          <ul className="mt-3 divide-y divide-border text-sm">
            {groups.length === 0 && <li className="py-2 text-muted-foreground">No groups yet.</li>}
            {groups.map((g) => (
              <li key={g.id} className="flex justify-between py-2">
                <span>{g.name}</span>
                <span className="text-muted-foreground">{g.count} contacts</span>
              </li>
            ))}
          </ul>
          <GroupForm />
        </Card>
        <Card>
          <h2 className="font-semibold">Segments</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Saved filters, evaluated when a campaign starts.
          </p>
          <ul className="mt-3 divide-y divide-border text-sm">
            {segments.length === 0 && (
              <li className="py-2 text-muted-foreground">No segments yet.</li>
            )}
            {segments.map((s) => (
              <li key={s.id} className="flex justify-between py-2">
                <span>{s.name}</span>
                <span className="text-muted-foreground">{s.count} now</span>
              </li>
            ))}
          </ul>
          <SegmentBuilder groups={groups.map((g) => ({ id: g.id, name: g.name }))} />
        </Card>
      </div>
      <Card>
        <h2 className="font-semibold">Custom fields</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Up to 25 extra fields per contact, used in message variables.
        </p>
        <CustomFieldForms fields={fields} canDelete={canDeleteFields} />
      </Card>
    </div>
  );
}
