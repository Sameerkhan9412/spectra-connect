'use client';

import { useActionState } from 'react';
import { Alert, Button, Card, Field, Select } from '@/components/ui';
import { createOrganizationAction } from '@/server/actions';

const TIMEZONES = [
  'Asia/Kolkata',
  'Asia/Dubai',
  'Asia/Singapore',
  'Europe/London',
  'America/New_York',
  'UTC',
];

export function OnboardingForm({ defaultEmail }: { defaultEmail: string }) {
  const [state, action, pending] = useActionState(createOrganizationAction, null);
  return (
    <Card>
      <p className="text-xs font-semibold uppercase tracking-wide text-brand">Step 1 of 6</p>
      <h1 className="mt-1 text-2xl font-bold">Set up your organization</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        You will be the owner. You can invite your team, connect WhatsApp and add credits next.
      </p>
      <form action={action} className="mt-6 space-y-4">
        {state && !state.ok && <Alert tone="danger">{state.message}</Alert>}
        <Field id="name" name="name" label="Business name" required maxLength={120} />
        <Field
          id="contactEmail"
          name="contactEmail"
          type="email"
          label="Contact email"
          defaultValue={defaultEmail}
          required
        />
        <Select id="timezone" name="timezone" label="Timezone" defaultValue="Asia/Kolkata">
          {TIMEZONES.map((tz) => (
            <option key={tz} value={tz}>
              {tz}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">
          Country: India (+91). More countries can be added later.
        </p>
        <Button type="submit" disabled={pending}>
          {pending ? 'Creating…' : 'Create organization'}
        </Button>
      </form>
    </Card>
  );
}
