'use client';

import { useActionState } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import {
  eraseContactAction,
  optInAction,
  optOutAction,
  updateContactAction,
} from '@/server/contact-actions';

function Feedback({ state }: { state: { ok: boolean; message?: string } | null }) {
  if (!state) return null;
  return (
    <Alert tone={state.ok ? 'success' : 'danger'}>
      {state.message ?? (state.ok ? 'Saved' : 'Something went wrong')}
    </Alert>
  );
}

export function EditContactForm(props: {
  contactId: string;
  name: string;
  email: string;
  tags: string;
}) {
  const [state, action, pending] = useActionState(updateContactAction, null);
  return (
    <form action={action} className="mt-3 space-y-3">
      <Feedback state={state} />
      <input type="hidden" name="contactId" value={props.contactId} />
      <Field id="e-name" name="name" label="Name" defaultValue={props.name} />
      <Field id="e-email" name="email" type="email" label="Email" defaultValue={props.email} />
      <Field
        id="e-tags"
        name="tags"
        label="Tags"
        hint="Comma separated"
        defaultValue={props.tags}
      />
      <Button type="submit" variant="secondary" disabled={pending}>
        {pending ? 'Saving…' : 'Save details'}
      </Button>
    </form>
  );
}

export function ConsentForms(props: {
  contactId: string;
  canConsent: boolean;
  canOptOut: boolean;
}) {
  const [inState, inAction, inPending] = useActionState(optInAction, null);
  const [outState, outAction, outPending] = useActionState(optOutAction, null);
  return (
    <div className="mt-4 space-y-5">
      {props.canConsent && (
        <form action={inAction} className="space-y-3">
          <Feedback state={inState} />
          <fieldset>
            <legend className="text-sm font-medium">Record opt-in for</legend>
            <div className="mt-2 flex flex-wrap gap-4 text-sm">
              {(['marketing', 'utility', 'authentication'] as const).map((s) => (
                <label key={s} className="flex items-center gap-2 capitalize">
                  <input
                    type="checkbox"
                    name="scopes"
                    value={s}
                    className="size-4 accent-[var(--brand)]"
                  />{' '}
                  {s}
                </label>
              ))}
            </div>
          </fieldset>
          <Field
            id="evidence"
            name="evidenceNote"
            label="How did they agree?"
            hint="Required. For example: “Ticked the WhatsApp box on the checkout form, 15-11-2026”."
            required
          />
          <input type="hidden" name="contactId" value={props.contactId} />
          <Button type="submit" variant="secondary" disabled={inPending}>
            {inPending ? 'Saving…' : 'Record opt-in'}
          </Button>
        </form>
      )}
      {props.canOptOut && (
        <form action={outAction} className="space-y-3 border-t border-border pt-4">
          <Feedback state={outState} />
          <input type="hidden" name="contactId" value={props.contactId} />
          <Field id="optout-note" name="note" label="Note (optional)" />
          <Button type="submit" variant="danger" disabled={outPending}>
            {outPending ? 'Saving…' : 'Record opt-out'}
          </Button>
        </form>
      )}
    </div>
  );
}

export function EraseContact({ contactId }: { contactId: string }) {
  const [state, action, pending] = useActionState(eraseContactAction, null);
  return (
    <form action={action} className="mt-3 space-y-3">
      <Feedback state={state} />
      <input type="hidden" name="contactId" value={contactId} />
      <Field
        id="erase-confirm"
        name="confirm"
        label="Type ERASE to confirm"
        autoComplete="off"
        required
      />
      <Button type="submit" variant="danger" disabled={pending}>
        {pending ? 'Erasing…' : 'Erase contact'}
      </Button>
    </form>
  );
}
