'use client';

import type { ConversationView } from '@spectra/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Field } from '@/components/ui';
import { inr } from '@/lib/money';
import { CLIENT_RULES, uploadMedia, waitForScan } from '@/lib/upload-media';
import {
  assignAction,
  conversationAction,
  listConversationsAction,
  noteAction,
  quickRepliesAction,
  replyAction,
  sendTemplateAction,
  simulateMessageAction,
  statusAction,
  templateOptionsAction,
  type ConversationList,
  type TemplateOptions,
} from '@/server/inbox-actions';

type Filter = {
  status: 'open' | 'pending' | 'resolved';
  assignee: 'all' | 'me' | 'unassigned';
  search: string;
};

const selectCls = 'rounded-lg border border-border bg-surface px-2 py-2 text-sm text-foreground';

function windowText(open: boolean, expiresAt: string | null, now: number) {
  if (!open || !expiresAt) return 'Window closed';
  const ms = new Date(expiresAt).getTime() - now;
  const h = Math.floor(ms / 3600_000);
  const m = Math.floor((ms % 3600_000) / 60_000);
  return `Window open · ${h} h ${m} m left`;
}

/** Three-pane inbox with realtime updates (SSE, polling fallback). */
export function InboxClient({
  initial,
  me,
  agents,
  canSimulate,
}: {
  initial: ConversationList;
  me: string;
  agents: { id: string; name: string }[];
  canSimulate: boolean;
}) {
  const [filter, setFilter] = useState<Filter>({ status: 'open', assignee: 'all', search: '' });
  const [list, setList] = useState(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const [conv, setConv] = useState<ConversationView | null>(null);
  const [live, setLive] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [now, setNow] = useState(() => Date.now());
  const selectedRef = useRef<string | null>(null);
  const filterRef = useRef(filter);
  useEffect(() => {
    selectedRef.current = selected;
    filterRef.current = filter;
  }, [selected, filter]);
  const nameOf = (id: string | null) =>
    id ? (agents.find((a) => a.id === id)?.name ?? 'Member') : 'Unassigned';

  const refreshList = useCallback(async () => {
    const f = filterRef.current;
    const r = await listConversationsAction({
      status: f.status,
      assignee: f.assignee,
      ...(f.search ? { search: f.search } : {}),
    });
    if (r.ok) setList(r.value);
  }, []);
  const refreshConv = useCallback(async () => {
    const id = selectedRef.current;
    if (!id) return;
    const r = await conversationAction(id);
    if (r.ok) setConv(r.value);
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // Realtime (INBOX-002): events carry IDs only; we refetch through authorized actions.
  useEffect(() => {
    let es: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    // 5g-S05: events are coalesced (one refetch at a time, at most every 500 ms); the open
    // conversation is refetched only when an event concerns it.
    let timer: ReturnType<typeof setTimeout> | null = null;
    let convDirty = false;
    const flush = () => {
      timer = null;
      void refreshList();
      if (convDirty) {
        convDirty = false;
        void refreshConv();
      }
    };
    const onEvent = (e?: MessageEvent<string>) => {
      try {
        const data = e ? (JSON.parse(e.data) as { conversationId?: string | null }) : null;
        if (!data || !data.conversationId || data.conversationId === selectedRef.current)
          convDirty = true;
      } catch {
        convDirty = true;
      }
      timer ??= setTimeout(flush, 500);
    };
    // EventSource reconnects by itself; the status line follows its open/error events.
    es = new EventSource('/api/realtime');
    es.addEventListener('inbox', (e) => onEvent(e));
    es.onopen = () => setLive('live');
    es.onerror = () => setLive('reconnecting');
    // Fallback polling (UX 5.4) while the stream is down.
    poll = setInterval(() => {
      if (es?.readyState !== EventSource.OPEN) onEvent();
    }, 10_000);
    return () => {
      es?.close();
      if (poll) clearInterval(poll);
      if (timer) clearTimeout(timer);
    };
  }, [refreshList, refreshConv]);

  useEffect(() => {
    void refreshList();
  }, [filter, refreshList]);

  useEffect(() => {
    if (selected) void refreshConv();
  }, [selected, refreshConv]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">Inbox</h1>
        <span className="text-xs text-muted-foreground" role="status">
          {live === 'live' ? 'Live' : live === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
        </span>
      </div>
      {canSimulate && <SimulatePanel onDone={() => void refreshList()} />}
      <div className="grid min-h-[60vh] gap-3 lg:grid-cols-[minmax(260px,1fr)_2fr_minmax(220px,1fr)]">
        <section
          aria-label="Conversations"
          className={`space-y-2 rounded-2xl border border-border bg-surface p-3 ${selected ? 'hidden lg:block' : ''}`}
        >
          <div className="flex flex-wrap gap-2">
            <label className="sr-only" htmlFor="f-status">
              Status
            </label>
            <select
              id="f-status"
              className={selectCls}
              value={filter.status}
              onChange={(e) => setFilter({ ...filter, status: e.target.value as Filter['status'] })}
            >
              <option value="open">Open</option>
              <option value="pending">Pending</option>
              <option value="resolved">Resolved</option>
            </select>
            <label className="sr-only" htmlFor="f-assignee">
              Assignee
            </label>
            <select
              id="f-assignee"
              className={selectCls}
              value={filter.assignee}
              onChange={(e) =>
                setFilter({ ...filter, assignee: e.target.value as Filter['assignee'] })
              }
            >
              <option value="all">All</option>
              <option value="me">Assigned to me</option>
              <option value="unassigned">Unassigned</option>
            </select>
          </div>
          <Field
            id="f-search"
            label="Search name or phone"
            value={filter.search}
            onChange={(e) => setFilter({ ...filter, search: e.target.value })}
          />
          {list.conversations.length === 0 ? (
            <p className="p-2 text-sm text-muted-foreground">
              No conversations here. Messages appear when customers write to your number.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {list.conversations.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(c.id)}
                    aria-current={c.id === selected ? 'true' : undefined}
                    className={`w-full rounded-lg px-2 py-2 text-left hover:bg-surface-muted ${c.id === selected ? 'bg-surface-muted' : ''}`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold">
                        {c.contactName ?? c.contactLabel}
                      </span>
                      {c.unread > 0 && <Badge tone="brand">{c.unread}</Badge>}
                    </span>
                    <span className="block truncate text-sm text-muted-foreground">
                      {c.preview}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {windowText(c.windowOpen, c.windowExpiresAt, now)} · {nameOf(c.assigneeId)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section
          aria-label="Conversation"
          className={`rounded-2xl border border-border bg-surface p-3 ${selected ? '' : 'hidden lg:block'}`}
        >
          {!conv || conv.id !== selected ? (
            <p className="p-4 text-sm text-muted-foreground">Choose a conversation.</p>
          ) : (
            <Thread
              conv={conv}
              now={now}
              me={me}
              nameOf={nameOf}
              onBack={() => setSelected(null)}
              onChanged={() => void refreshConv().then(refreshList)}
            />
          )}
        </section>
        <aside aria-label="Contact" className="rounded-2xl border border-border bg-surface p-3">
          {conv && conv.id === selected && conv.contact ? (
            <SidePanel
              conv={conv}
              me={me}
              agents={agents}
              onChanged={() => void refreshConv().then(refreshList)}
            />
          ) : (
            <p className="text-sm text-muted-foreground">Contact details appear here.</p>
          )}
        </aside>
      </div>
    </div>
  );
}

function Thread({
  conv,
  now,
  me,
  nameOf,
  onBack,
  onChanged,
}: {
  conv: ConversationView;
  now: number;
  me: string;
  nameOf: (id: string | null) => string;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [mode, setMode] = useState<'reply' | 'note'>('reply');
  const [text, setText] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  // 5h: one attachment per message, uploaded and scanned before it can be sent.
  const [attachment, setAttachment] = useState<{
    assetId?: string;
    name: string;
    state: 'uploading' | 'checking' | 'ready' | 'failed';
    progress: number;
    message?: string;
  } | null>(null);

  async function attach(file: File) {
    setAttachment({ name: file.name, state: 'uploading', progress: 0 });
    const r = await uploadMedia(file, 'attachment', (p) =>
      setAttachment((a) => (a ? { ...a, progress: p } : a)),
    );
    if (!r.ok) {
      setAttachment({ name: file.name, state: 'failed', progress: 0, message: r.message });
      return;
    }
    setAttachment({ assetId: r.assetId, name: file.name, state: 'checking', progress: 100 });
    const v = await waitForScan(r.assetId);
    setAttachment((a) =>
      a?.assetId !== r.assetId
        ? a
        : v.status === 'available'
          ? { ...a, state: 'ready' }
          : {
              ...a,
              state: 'failed',
              message:
                v.status === 'rejected'
                  ? `This file was rejected: ${v.reason ?? 'it failed the safety check'}.`
                  : 'The file is still being checked. Try again shortly.',
            },
    );
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [quick, setQuick] = useState<{ shortcut: string; body: string }[]>([]);
  useEffect(() => {
    void quickRepliesAction().then((r) => r.ok && setQuick(r.value));
  }, []);
  const items = [
    ...conv.messages.map((m) => ({ ...m, kind: 'message' as const })),
    ...conv.notes.map((n) => ({ ...n, kind: 'note' as const })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const recentOther =
    conv.lastOutboundBy &&
    conv.lastOutboundBy.userId !== me &&
    now - new Date(conv.lastOutboundBy.at).getTime() < 120_000;
  const matches = text.startsWith('/')
    ? quick.filter((q) => q.shortcut.startsWith(text.slice(1)))
    : [];

  async function submit() {
    setBusy(true);
    setError(null);
    const media =
      mode === 'reply' && attachment?.state === 'ready' ? attachment.assetId : undefined;
    const r =
      mode === 'note'
        ? await noteAction(conv.id, text)
        : await replyAction(conv.id, text, key, media);
    setBusy(false);
    if (r.ok) {
      setText('');
      if (media) setAttachment(null);
      setKey(crypto.randomUUID());
      onChanged();
    } else setError(r.message);
  }

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div>
          <button type="button" className="text-sm text-brand lg:hidden" onClick={onBack}>
            ← Conversations
          </button>
          <h2 className="font-semibold">{conv.contact?.name ?? conv.contact?.label}</h2>
          <p className="text-xs text-muted-foreground" data-testid="window-state">
            {windowText(conv.window.open, conv.window.expiresAt, now)}
          </p>
        </div>
      </div>
      {conv.contact?.optedOut && (
        <Alert tone="warning">
          This contact opted out. You can reply only after they message you.
        </Alert>
      )}
      {recentOther && (
        <Alert tone="info">
          {nameOf(conv.lastOutboundBy!.userId)} replied in the last 2 minutes.
        </Alert>
      )}
      <ol
        className="flex-1 space-y-2 overflow-y-auto rounded-lg bg-chat-canvas p-3"
        aria-label="Messages"
      >
        {items.map((it) =>
          it.kind === 'note' ? (
            <li
              key={`n-${it.id}`}
              className="mx-auto max-w-md rounded-lg bg-note p-2 text-sm text-note-foreground"
            >
              <span className="block text-xs font-semibold">
                Internal note — not sent to customer · {nameOf(it.authorId)}
              </span>
              {it.body}
            </li>
          ) : (
            <li
              key={it.id}
              className={`flex ${it.direction === 'out' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-md rounded-lg px-3 py-2 text-sm ${it.direction === 'out' ? 'bg-bubble-out text-bubble-out-foreground' : 'bg-bubble-in text-bubble-in-foreground'}`}
              >
                {it.media && <MessageMedia media={it.media} />}
                {(it.body || !it.media) && (
                  <p className="whitespace-pre-wrap break-words">{it.body || `[${it.type}]`}</p>
                )}
                <p className="mt-1 text-xs text-bubble-meta">
                  {new Date(it.at).toLocaleTimeString('en-IN', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  {it.direction === 'out' ? ` · ${STATUS_TEXT[it.status] ?? it.status}` : ''}
                  {it.origin === 'campaign' ? ' · campaign' : ''}
                </p>
              </div>
            </li>
          ),
        )}
      </ol>
      {conv.send.canReply && (
        <div
          className={`space-y-2 rounded-xl border border-border p-3 ${mode === 'note' ? 'bg-note' : ''}`}
        >
          <fieldset className="flex gap-4 text-sm">
            <legend className="sr-only">Composer mode</legend>
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="mode"
                checked={mode === 'reply'}
                onChange={() => setMode('reply')}
              />{' '}
              Reply
            </label>
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="mode"
                checked={mode === 'note'}
                onChange={() => setMode('note')}
              />{' '}
              Internal note
            </label>
          </fieldset>
          {mode === 'reply' && conv.send.blocker ? (
            <Alert tone="warning">{conv.send.blocker}</Alert>
          ) : mode === 'reply' && !conv.window.open ? (
            <div className="space-y-2">
              <p className="text-sm">
                The 24-hour window is closed. You can only send an approved template.
              </p>
              <Button onClick={() => setPicker(true)}>Send template</Button>
            </div>
          ) : (
            <>
              <label htmlFor="composer" className="sr-only">
                {mode === 'note' ? 'Internal note' : 'Message'}
              </label>
              <textarea
                id="composer"
                className="w-full rounded-lg border border-border bg-surface p-2 text-sm text-foreground"
                rows={3}
                maxLength={mode === 'note' ? 2000 : 4096}
                placeholder={
                  mode === 'note'
                    ? 'Only your team sees this'
                    : 'Type a message… ( / for quick replies)'
                }
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              {matches.length > 0 && (
                <ul className="rounded-lg border border-border text-sm" aria-label="Quick replies">
                  {matches.slice(0, 5).map((q) => (
                    <li key={q.shortcut}>
                      <button
                        type="button"
                        className="w-full px-2 py-1 text-left hover:bg-surface-muted"
                        onClick={() => setText(q.body)}
                      >
                        /{q.shortcut} — {q.body.slice(0, 60)}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {mode === 'reply' && (
                <div className="space-y-1 text-sm">
                  <label htmlFor="attach-file" className="font-medium">
                    Attach a file
                  </label>
                  <input
                    id="attach-file"
                    type="file"
                    accept={CLIENT_RULES.attachment.accept}
                    className="block text-sm"
                    disabled={attachment?.state === 'uploading' || attachment?.state === 'checking'}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void attach(f);
                      e.target.value = '';
                    }}
                  />
                  {attachment && (
                    <p
                      data-testid="attachment-state"
                      className={
                        attachment.state === 'failed' ? 'text-danger' : 'text-muted-foreground'
                      }
                    >
                      📎 {attachment.name} —{' '}
                      {attachment.state === 'uploading'
                        ? `uploading ${attachment.progress}%`
                        : attachment.state === 'checking'
                          ? 'checking file…'
                          : attachment.state === 'ready'
                            ? 'ready to send'
                            : attachment.message}{' '}
                      <button
                        type="button"
                        className="text-brand underline"
                        onClick={() => setAttachment(null)}
                      >
                        Remove
                      </button>
                    </p>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {mode === 'reply' && conv.send.replyEstimatePaise
                    ? `Up to ${inr(conv.send.replyEstimatePaise)} from credits (often free within WhatsApp's monthly allowance)`
                    : mode === 'note'
                      ? 'Not sent to the customer'
                      : ''}
                </span>
                <Button
                  onClick={() => void submit()}
                  disabled={
                    busy ||
                    (mode === 'note'
                      ? !text.trim()
                      : !text.trim() && attachment?.state !== 'ready') ||
                    (mode === 'reply' &&
                      !!attachment &&
                      attachment.state !== 'ready' &&
                      attachment.state !== 'failed')
                  }
                >
                  {mode === 'note' ? 'Add note' : 'Send'}
                </Button>
              </div>
            </>
          )}
          {error && <Alert tone="danger">{error}</Alert>}
        </div>
      )}
      {picker && conv.contact && (
        <TemplatePicker
          contactId={conv.contact.id}
          onClose={() => setPicker(false)}
          onSent={() => {
            setPicker(false);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

type MediaInfo = NonNullable<ConversationView['messages'][number]['media']>;

/** Attachments: shown only after the malware scan passed (BR-026); never a storage URL. */
function MessageMedia({ media }: { media: MediaInfo }) {
  const note = (t: string) => <p className="text-xs italic">📎 {t}</p>;
  if (media.error === 'unavailable') return note('Attachment expired before it could be saved');
  if (media.error === 'unsupported') return note('Attachment type not supported');
  if (media.error === 'too_large') return note('Attachment too large to save');
  if (
    !media.assetId ||
    !media.status ||
    media.status === 'quarantined' ||
    media.status === 'pending_upload'
  )
    return note('Checking file…');
  if (media.status === 'rejected') return note('Attachment blocked: it failed the safety check');
  if (media.status !== 'available') return note('Attachment deleted');
  const url = `/api/media/${media.assetId}/content`;
  if (media.kind === 'image')
    return (
      <a href={url} target="_blank" rel="noreferrer" className="mb-1 block">
        {/* eslint-disable-next-line @next/next/no-img-element -- authorized proxy */}
        <img src={url} alt={media.filename ?? 'Image attachment'} className="max-h-48 rounded" />
      </a>
    );
  return (
    <a href={`${url}?download=1`} className="mb-1 block text-xs font-semibold underline">
      📎 {media.filename ?? `${media.kind} attachment`}
    </a>
  );
}

const STATUS_TEXT: Record<string, string> = {
  queued: 'Sending',
  submitted: 'Accepted',
  sent: 'Sent ✓',
  delivered: 'Delivered ✓✓',
  read: 'Read ✓✓',
  failed: 'Failed',
  unknown: 'Outcome unknown',
  failed_unreconciled: 'Not confirmed',
};

/** Template picker filtered per §4.1 (INBOX-008); also used for MSG-009 on the contact page. */
export function TemplatePicker({
  contactId,
  onClose,
  onSent,
}: {
  contactId: string;
  onClose: () => void;
  onSent: () => void;
}) {
  const [opts, setOpts] = useState<TemplateOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string>('');
  const [params, setParams] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID());
  useEffect(() => {
    void templateOptionsAction(contactId).then((r) =>
      r.ok ? setOpts(r.value) : setError(r.message),
    );
  }, [contactId]);
  const t = opts?.templates.find((x) => x.id === chosen);
  const preview = t
    ? t.body.replace(/\{\{(\d{1,2})\}\}/g, (_, n: string) => params[Number(n) - 1] || `{{${n}}}`)
    : '';
  return (
    <section
      aria-labelledby="picker-title"
      className="space-y-3 rounded-xl border border-border p-3"
    >
      <h3 id="picker-title" className="font-semibold">
        Send a template
      </h3>
      {error && <Alert tone="danger">{error}</Alert>}
      {!opts ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : opts.templates.length === 0 ? (
        <p className="text-sm text-muted-foreground">No approved templates yet.</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {opts.templates.map((x) => (
            <li key={x.id}>
              <label
                className={`flex items-start gap-2 ${x.allowed ? '' : 'text-muted-foreground'}`}
              >
                <input
                  type="radio"
                  name="tpl"
                  disabled={!x.allowed}
                  checked={chosen === x.id}
                  onChange={() => {
                    setChosen(x.id);
                    setParams(Array(x.variables).fill(''));
                  }}
                />
                <span>
                  {x.name} ({x.category})
                  {x.allowed && x.pricePaise ? ` · ${inr(x.pricePaise)}` : ''}
                  {!x.allowed && <span className="block text-xs">{x.reason}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {t && (
        <div className="space-y-2">
          {params.map((p, i) => (
            <Field
              key={i}
              id={`tp-${i}`}
              label={`Value for {{${i + 1}}}`}
              value={p}
              onChange={(e) => setParams((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
              required
            />
          ))}
          <p className="rounded-lg bg-bubble-out px-3 py-2 text-sm text-bubble-out-foreground">
            {preview}
          </p>
          <p className="text-xs text-muted-foreground">
            {t.pricePaise ? `${inr(t.pricePaise)} from credits · ` : ''}Available{' '}
            {inr(opts!.availablePaise)}
          </p>
        </div>
      )}
      <div className="flex gap-2">
        <Button
          disabled={!t || busy || params.some((p) => !p.trim())}
          onClick={() => {
            setBusy(true);
            void sendTemplateAction({
              contactId,
              templateId: chosen,
              params,
              clientRequestKey: key,
            }).then((r) => {
              setBusy(false);
              if (r.ok) onSent();
              else setError(r.message);
            });
          }}
        >
          Send
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

function SidePanel({
  conv,
  me,
  agents,
  onChanged,
}: {
  conv: ConversationView;
  me: string;
  agents: { id: string; name: string }[];
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const run = (p: Promise<{ ok: boolean; message?: string }>) =>
    void p.then((r) => (r.ok ? (setError(null), onChanged()) : setError(r.message ?? 'Failed')));
  const c = conv.contact!;
  return (
    <div className="space-y-4 text-sm">
      <div>
        <h2 className="font-semibold">{c.name ?? c.label}</h2>
        <p className="text-muted-foreground">{c.label}</p>
        {c.bsuidOnly && <Badge tone="neutral">WhatsApp user ID only</Badge>}
      </div>
      <div>
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">Consent</h3>
        <ul>
          {(['marketing', 'utility', 'authentication'] as const).map((s) => (
            <li key={s} className="flex justify-between">
              <span className="capitalize">{s}</span>
              <span>
                {c.consent[s] === 'opted_in'
                  ? 'Opted in'
                  : c.consent[s] === 'opted_out'
                    ? 'Opted out'
                    : 'Unknown'}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {c.tags.length > 0 && <p>Tags: {c.tags.join(', ')}</p>}
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">Assignment</h3>
        <p>
          {conv.assigneeId
            ? (agents.find((a) => a.id === conv.assigneeId)?.name ?? 'Member')
            : 'Unassigned'}
        </p>
        {conv.can.assignOthers ? (
          <>
            <label htmlFor="assign" className="sr-only">
              Assign to
            </label>
            <select
              id="assign"
              className={selectCls}
              value={conv.assigneeId ?? ''}
              onChange={(e) => run(assignAction(conv.id, e.target.value || null))}
            >
              <option value="">Unassigned</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </>
        ) : conv.assigneeId === me ? (
          <Button variant="secondary" size="sm" onClick={() => run(assignAction(conv.id, null))}>
            Unassign
          </Button>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => run(assignAction(conv.id, me))}>
            Assign to me
          </Button>
        )}
      </div>
      {conv.can.notes && (
        <div className="flex gap-2">
          {conv.status !== 'resolved' ? (
            <Button size="sm" onClick={() => run(statusAction(conv.id, 'resolved'))}>
              Resolve
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => run(statusAction(conv.id, 'open'))}
            >
              Reopen
            </Button>
          )}
        </div>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
    </div>
  );
}

function SimulatePanel({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState('+919876543210');
  const [name, setName] = useState('Test Customer');
  const [text, setText] = useState('Hi! Is the blue one in stock?');
  const [msg, setMsg] = useState<string | null>(null);
  if (!open) {
    return (
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        Simulate a customer message
      </Button>
    );
  }
  return (
    <section
      aria-labelledby="sim-title"
      className="space-y-2 rounded-xl border border-dashed border-border p-3"
    >
      <h2 id="sim-title" className="font-semibold">
        Simulate a customer message (test mode)
      </h2>
      <div className="grid gap-2 sm:grid-cols-3">
        <Field
          id="sim-phone"
          label="From (phone)"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
        <Field
          id="sim-name"
          label="Profile name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Field
          id="sim-text"
          label="Message text"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      <div className="flex gap-2">
        <Button
          size="sm"
          onClick={() =>
            void simulateMessageAction(phone, text, name).then((r) => {
              setMsg(r.ok ? 'Sent. It appears in a moment.' : r.message);
              if (r.ok) setTimeout(onDone, 1500);
            })
          }
        >
          Send as customer
        </Button>
        <Button size="sm" variant="secondary" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      {msg && (
        <p className="text-sm" role="status">
          {msg}
        </p>
      )}
    </section>
  );
}
