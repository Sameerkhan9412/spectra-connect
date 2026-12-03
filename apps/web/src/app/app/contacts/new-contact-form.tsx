'use client';

import Link from 'next/link';
import { useActionState } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { createContactAction } from '@/server/contact-actions';

export function NewContactForm() {
  const [state, action, pending] = useActionState(createContactAction, null);
  const existingId =
    state && !state.ok ? (state as { data?: Record<string, string> }).data?.existingId : undefined;
  return (
    <form action={action} className="space-y-3">
      <h2 className="font-semibold">Add a contact</h2>
      {state && !state.ok && (
        <Alert tone="danger">
          {state.message}
          {existingId && (
            <>
              {' '}
              <Link className="font-semibold underline" href={`/app/contacts/${existingId}`}>
                Open the existing contact
              </Link>
            </>
          )}
        </Alert>
      )}
      <div className="grid gap-3 md:grid-cols-4">
        <Field
          id="c-phone"
          name="phone"
          label="Phone"
          hint="Indian numbers can omit +91"
          required
        />
        <Field id="c-name" name="name" label="Name" />
        <Field id="c-email" name="email" type="email" label="Email" />
        <Field id="c-tags" name="tags" label="Tags" hint="Comma separated" />
      </div>
      <p className="text-xs text-muted-foreground">
        New contacts start with consent “unknown” until you record how they agreed to receive
        messages.
      </p>
      <Button type="submit" disabled={pending}>
        {pending ? 'Adding…' : 'Add contact'}
      </Button>
    </form>
  );
}
