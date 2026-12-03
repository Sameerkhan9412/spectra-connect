'use client';

import { useActionState } from 'react';
import { Alert, Button, Field, Select } from '@/components/ui';
import {
  createCustomFieldAction,
  createGroupAction,
  deleteCustomFieldAction,
  previewSegmentAction,
  saveSegmentAction,
} from '@/server/contact-actions';

function Feedback({ state }: { state: { ok: boolean; message?: string } | null }) {
  if (!state) return null;
  return <Alert tone={state.ok ? 'success' : 'danger'}>{state.message ?? ''}</Alert>;
}

export function GroupForm() {
  const [state, action, pending] = useActionState(createGroupAction, null);
  return (
    <form action={action} className="mt-4 flex items-end gap-2">
      <div className="flex-1">
        <Field id="group-name" name="name" label="New group" required />
      </div>
      <Button type="submit" variant="secondary" disabled={pending}>
        Create
      </Button>
      <div className="sr-only" aria-live="polite">
        {state?.message}
      </div>
      {state && !state.ok && (
        <div className="w-full">
          <Feedback state={state} />
        </div>
      )}
    </form>
  );
}

export function SegmentBuilder({ groups }: { groups: { id: string; name: string }[] }) {
  const [preview, previewAction, previewing] = useActionState(previewSegmentAction, null);
  const [saved, saveAction, saving] = useActionState(saveSegmentAction, null);
  return (
    <form className="mt-4 space-y-3">
      <Field id="seg-tags" name="tags" label="Has all tags" hint="Comma separated" />
      <Select id="seg-group" name="groupId" label="In group" defaultValue="">
        <option value="">Any group</option>
        {groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name}
          </option>
        ))}
      </Select>
      <div className="grid grid-cols-2 gap-3">
        <Select id="seg-scope" name="consentScope" label="Consent type" defaultValue="">
          <option value="">Any</option>
          <option value="marketing">Marketing</option>
          <option value="utility">Utility</option>
          <option value="authentication">Authentication</option>
        </Select>
        <Select id="seg-status" name="consentStatus" label="Consent status" defaultValue="">
          <option value="">Any</option>
          <option value="opted_in">Opted in</option>
          <option value="opted_out">Opted out</option>
          <option value="unknown">Unknown</option>
        </Select>
      </div>
      <Feedback state={preview} />
      <Button type="submit" formAction={previewAction} variant="secondary" disabled={previewing}>
        Preview count
      </Button>
      <div className="flex items-end gap-2 border-t border-border pt-3">
        <div className="flex-1">
          <Field id="seg-name" name="name" label="Segment name" />
        </div>
        <Button type="submit" formAction={saveAction} disabled={saving}>
          Save segment
        </Button>
      </div>
      <Feedback state={saved} />
    </form>
  );
}

export function CustomFieldForms({
  fields,
  canDelete,
}: {
  fields: { key: string; label: string; type: string; options: string[] }[];
  canDelete: boolean;
}) {
  const [state, action, pending] = useActionState(createCustomFieldAction, null);
  const [delState, delAction] = useActionState(deleteCustomFieldAction, null);
  return (
    <div className="mt-3 space-y-4">
      <ul className="divide-y divide-border text-sm">
        {fields.length === 0 && (
          <li className="py-2 text-muted-foreground">No custom fields yet.</li>
        )}
        {fields.map((f) => (
          <li key={f.key} className="flex items-center justify-between gap-2 py-2">
            <span>
              <strong>{f.label}</strong>{' '}
              <code className="text-xs text-muted-foreground">{f.key}</code> · {f.type}
              {f.options.length ? ` (${f.options.join(', ')})` : ''}
            </span>
            {canDelete && (
              <form action={delAction}>
                <input type="hidden" name="key" value={f.key} />
                <Button size="sm" variant="secondary" type="submit">
                  Delete
                </Button>
              </form>
            )}
          </li>
        ))}
      </ul>
      <Feedback state={delState} />
      <form
        action={action}
        className="grid gap-3 md:grid-cols-[1fr_1fr_160px_1fr_auto] md:items-end"
      >
        <Field id="cf-label" name="label" label="Label" required />
        <Field id="cf-key" name="key" label="Key" hint="e.g. city" required />
        <Select id="cf-type" name="type" label="Type" defaultValue="text">
          <option value="text">Text</option>
          <option value="number">Number</option>
          <option value="date">Date</option>
          <option value="boolean">Yes / no</option>
          <option value="select">Choice</option>
        </Select>
        <Field id="cf-options" name="options" label="Choices" hint="For Choice, comma separated" />
        <Button type="submit" variant="secondary" disabled={pending}>
          Add field
        </Button>
      </form>
      <Feedback state={state} />
    </div>
  );
}
