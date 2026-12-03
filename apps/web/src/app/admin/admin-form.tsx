'use client';

import type { ReactNode } from 'react';
import { useGuardedAction } from '@/components/guarded-action';
import { Alert, Button } from '@/components/ui';
import type { ActionResult } from '@/server/actions';

/**
 * Admin form: submits a server action and, when the service asks for re-authentication
 * (AUTH-010), asks for the password and code and retries. The dialog sits outside the form.
 */
export function AdminForm({
  action,
  submitLabel,
  children,
  variant = 'primary',
  label,
}: {
  action: (prev: ActionResult | null, fd: FormData) => Promise<ActionResult>;
  submitLabel: string;
  children?: ReactNode;
  variant?: 'primary' | 'secondary' | 'danger';
  label?: string;
}) {
  const g = useGuardedAction(action);
  return (
    <>
      <form
        action={(fd) => void g.submit(fd)}
        className="space-y-3"
        aria-label={label ?? submitLabel}
      >
        {children}
        {g.result && (
          <Alert tone={g.result.ok ? 'success' : 'danger'}>
            {g.result.ok ? (g.result.message ?? 'Done.') : g.result.message}
          </Alert>
        )}
        <Button type="submit" variant={variant} size="sm" disabled={g.pending}>
          {g.pending ? 'Working…' : submitLabel}
        </Button>
      </form>
      {g.dialog}
    </>
  );
}

export function TextArea({
  id,
  name,
  label,
  required,
  placeholder,
}: {
  id: string;
  name: string;
  label: string;
  required?: boolean;
  placeholder?: string;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <textarea
        id={id}
        name={name}
        required={required}
        rows={2}
        maxLength={500}
        placeholder={placeholder}
        className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-base md:text-sm"
      />
    </div>
  );
}
