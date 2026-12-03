'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { authClient } from '@/lib/auth-client';

interface SessionRow {
  id: string;
  token: string;
  createdAt: Date;
  userAgent?: string | null;
  ipAddress?: string | null;
}

const DATE = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export function Sessions() {
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const load = useCallback(async () => {
    const [list, me] = await Promise.all([authClient.listSessions(), authClient.getSession()]);
    setRows((list.data as SessionRow[] | null) ?? []);
    setCurrent(me.data?.session.id ?? null);
  }, []);
  useEffect(() => {
    // Fetch after mount; state is set asynchronously when the request resolves.
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  if (!rows) return <p className="mt-3 text-sm text-muted-foreground">Loading sessions…</p>;
  return (
    <ul className="mt-3 divide-y divide-border">
      {rows.map((s) => (
        <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
          <span>
            <span className="font-medium">{s.userAgent?.slice(0, 60) ?? 'Unknown device'}</span>
            <span className="block text-xs text-muted-foreground">
              Signed in {DATE.format(new Date(s.createdAt))}
              {s.id === current ? ' · this device' : ''}
            </span>
          </span>
          {s.id !== current && (
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                await authClient.revokeSession({ token: s.token });
                await load();
              }}
            >
              Sign out
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ChangePassword() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, setPending] = useState(false);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const newPassword = String(fd.get('newPassword') ?? '');
    if (newPassword.length < 12) return setMsg({ ok: false, text: 'Use at least 12 characters.' });
    setPending(true);
    const res = await authClient.changePassword({
      currentPassword: String(fd.get('currentPassword') ?? ''),
      newPassword,
      revokeOtherSessions: true,
    });
    setPending(false);
    if (res.error) return setMsg({ ok: false, text: 'The current password is incorrect.' });
    form.reset();
    setMsg({ ok: true, text: 'Password changed. Your other sessions were signed out.' });
  }
  return (
    <form onSubmit={onSubmit} className="mt-4 space-y-3" noValidate>
      {msg && <Alert tone={msg.ok ? 'success' : 'danger'}>{msg.text}</Alert>}
      <Field
        id="currentPassword"
        name="currentPassword"
        type="password"
        label="Current password"
        autoComplete="current-password"
        required
      />
      <Field
        id="newPassword"
        name="newPassword"
        type="password"
        label="New password"
        autoComplete="new-password"
        hint="At least 12 characters."
        required
      />
      <Button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Change password'}
      </Button>
    </form>
  );
}
