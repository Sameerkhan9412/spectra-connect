'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { Alert, Button, Field, Select } from '@/components/ui';
import {
  changeRoleAction,
  inviteMemberAction,
  reauthenticateAction,
  revokeInvitationAction,
  setMemberStatusAction,
  type ActionResult,
} from '@/server/actions';

type RoleOption = { role: string; label: string };

/** AUTH-010 re-authentication dialog (password + authenticator code). */
function ReauthDialog({
  open,
  onDone,
  onCancel,
}: {
  open: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [state, action, pending] = useActionState(reauthenticateAction, null);
  useEffect(() => {
    if (open && !ref.current?.open) ref.current?.showModal();
    if (!open && ref.current?.open) ref.current.close();
  }, [open]);
  useEffect(() => {
    if (state?.ok) onDone();
  }, [state, onDone]);
  return (
    <dialog
      ref={ref}
      onCancel={onCancel}
      aria-labelledby="reauth-title"
      className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 text-foreground backdrop:bg-black/40"
    >
      <h2 id="reauth-title" className="text-lg font-semibold">
        Confirm it&apos;s you
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        This action needs your password and, if enabled, a code from your authenticator app.
      </p>
      <form action={action} className="mt-4 space-y-3">
        {state && !state.ok && <Alert tone="danger">{state.message}</Alert>}
        <Field
          id="reauth-password"
          name="password"
          type="password"
          label="Password"
          autoComplete="current-password"
          required
        />
        <Field
          id="reauth-code"
          name="code"
          label="Authenticator code"
          autoComplete="one-time-code"
          inputMode="numeric"
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? 'Checking…' : 'Confirm'}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

/** Runs a server action; on REAUTH_REQUIRED it asks for re-authentication and retries. */
function useGuardedAction(fn: (prev: ActionResult | null, fd: FormData) => Promise<ActionResult>) {
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, setPending] = useState(false);
  const [reauth, setReauth] = useState<FormData | null>(null);
  async function submit(fd: FormData) {
    setPending(true);
    const res = await fn(null, fd);
    setPending(false);
    if (!res.ok && res.code === 'REAUTH_REQUIRED') {
      setReauth(fd);
      return;
    }
    setResult(res);
  }
  const dialog = (
    <ReauthDialog
      open={reauth !== null}
      onCancel={() => setReauth(null)}
      onDone={() => {
        const fd = reauth;
        setReauth(null);
        if (fd) void submit(fd);
      }}
    />
  );
  return { result, pending, submit, dialog };
}

export function InviteForm({ roles }: { roles: RoleOption[] }) {
  const { result, pending, submit, dialog } = useGuardedAction(inviteMemberAction);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (result?.ok) formRef.current?.reset();
  }, [result]);
  return (
    <>
      <form
        ref={formRef}
        action={submit}
        className="mt-4 grid gap-3 sm:grid-cols-[1fr_200px_auto] sm:items-end"
      >
        <Field id="invite-email" name="email" type="email" label="Email" required />
        <Select id="invite-role" name="role" label="Role" defaultValue={roles[0]?.role}>
          {roles.map((r) => (
            <option key={r.role} value={r.role}>
              {r.label}
            </option>
          ))}
        </Select>
        <Button type="submit" disabled={pending}>
          {pending ? 'Sending…' : 'Send invitation'}
        </Button>
      </form>
      {roles.length <= 2 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Only owners can add admins, billing managers and developers.
        </p>
      )}
      {result && (
        <div className="mt-3">
          <Alert tone={result.ok ? 'success' : 'danger'}>
            {result.ok ? result.message : result.message}
          </Alert>
        </div>
      )}
      {dialog}
    </>
  );
}

export function MemberActions(props: {
  membershipId: string;
  name: string;
  role: string;
  status: string;
  roles: RoleOption[];
}) {
  const role = useGuardedAction(changeRoleAction);
  const status = useGuardedAction(setMemberStatusAction);
  const feedback = role.result ?? status.result;
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        <form action={role.submit} className="flex items-center gap-1">
          <input type="hidden" name="membershipId" value={props.membershipId} />
          <label htmlFor={`role-${props.membershipId}`} className="sr-only">
            Role for {props.name}
          </label>
          <select
            id={`role-${props.membershipId}`}
            name="role"
            defaultValue={props.role}
            className="rounded-md border border-border bg-surface px-2 py-1.5 text-xs"
          >
            {props.roles.map((r) => (
              <option key={r.role} value={r.role}>
                {r.label}
              </option>
            ))}
          </select>
          <Button size="sm" variant="secondary" type="submit" disabled={role.pending}>
            Save
          </Button>
        </form>
        <form action={status.submit}>
          <input type="hidden" name="membershipId" value={props.membershipId} />
          <input
            type="hidden"
            name="status"
            value={props.status === 'active' ? 'suspended' : 'active'}
          />
          <Button size="sm" variant="secondary" type="submit" disabled={status.pending}>
            {props.status === 'active' ? 'Suspend' : 'Reactivate'}
          </Button>
        </form>
        <form
          action={status.submit}
          onSubmit={(e) => {
            if (
              !window.confirm(
                `Remove ${props.name} from this organization? They lose access immediately.`,
              )
            )
              e.preventDefault();
          }}
        >
          <input type="hidden" name="membershipId" value={props.membershipId} />
          <input type="hidden" name="status" value="removed" />
          <Button size="sm" variant="danger" type="submit" disabled={status.pending}>
            Remove
          </Button>
        </form>
      </div>
      {feedback && (
        <p role="status" className={`text-xs ${feedback.ok ? 'text-success' : 'text-danger'}`}>
          {feedback.ok ? feedback.message : feedback.message}
        </p>
      )}
      {role.dialog}
      {status.dialog}
    </div>
  );
}

export function InvitationRow(props: {
  invitationId: string;
  email: string;
  roleLabel: string;
  expires: string;
  manageable: boolean;
}) {
  const [state, action, pending] = useActionState(revokeInvitationAction, null);
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
      <span>
        <span className="font-medium">{props.email}</span>
        <span className="text-muted-foreground">
          {' '}
          · {props.roleLabel} · expires {props.expires}
        </span>
      </span>
      {props.manageable && (
        <form action={action}>
          <input type="hidden" name="invitationId" value={props.invitationId} />
          <Button size="sm" variant="secondary" type="submit" disabled={pending}>
            Revoke
          </Button>
        </form>
      )}
      {state && !state.ok && (
        <span role="alert" className="w-full text-xs text-danger">
          {state.message}
        </span>
      )}
    </li>
  );
}
