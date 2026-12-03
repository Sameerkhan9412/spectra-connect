import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  DoubleTickIcon,
  InboxIcon,
  MegaphoneIcon,
  ContactsIcon,
  TemplateIcon,
  WalletIcon,
  ChartIcon,
  BrandMark,
} from '@/components/icons';
import { serverConfig } from '@/lib/server-config';
import { tokens, type TokenName } from '@/theme/tokens';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Theme preview', robots: { index: false } };

const SWATCHES: TokenName[] = [
  'header',
  'brand',
  'accent',
  'background',
  'surface',
  'chat-canvas',
  'bubble-out',
  'bubble-in',
  'note',
  'success',
  'info',
  'warning',
  'danger',
];

const BADGES = [
  { label: 'Delivered', cls: 'bg-success-soft text-success' },
  { label: 'Read', cls: 'bg-success-soft text-success' },
  { label: 'Sending', cls: 'bg-info-soft text-info' },
  { label: 'Outcome unknown', cls: 'bg-warning-soft text-warning' },
  { label: 'Paused', cls: 'bg-warning-soft text-warning' },
  { label: 'Failed', cls: 'bg-danger-soft text-danger' },
  { label: 'Draft', cls: 'bg-surface-muted text-muted-foreground' },
];

const NAV = [
  { icon: InboxIcon, label: 'Inbox', active: true },
  { icon: MegaphoneIcon, label: 'Campaigns' },
  { icon: ContactsIcon, label: 'Contacts' },
  { icon: TemplateIcon, label: 'Templates' },
  { icon: WalletIcon, label: 'Billing' },
  { icon: ChartIcon, label: 'Reports' },
];

/** Theme preview for design review (CR-006). Not available in production. */
export default function DesignPreviewPage() {
  if (serverConfig().APP_ENV === 'production') notFound();
  return (
    <main id="main" className="mx-auto max-w-6xl space-y-10 px-4 py-8">
      <header>
        <h1 className="text-3xl font-bold">Theme preview</h1>
        <p className="mt-1 text-muted-foreground">
          Platform theme tokens and core components. Synthetic data.
        </p>
      </header>

      <section aria-labelledby="colours">
        <h2 id="colours" className="text-xl font-semibold">
          Colours
        </h2>
        <ul className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          {SWATCHES.map((name) => (
            <li
              key={name}
              className="overflow-hidden rounded-lg border border-border bg-surface text-xs"
            >
              <div className="h-12" style={{ background: `var(--${name})` }} />
              <div className="p-2">
                <p className="font-medium">{name}</p>
                <p className="text-muted-foreground">
                  {tokens.light[name]} / {tokens.dark[name]}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="controls" className="space-y-4">
        <h2 id="controls" className="text-xl font-semibold">
          Buttons and status
        </h2>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-brand-foreground hover:bg-brand-hover"
          >
            Reserve ₹2,464.00 and launch
          </button>
          <button
            type="button"
            className="rounded-lg border border-border bg-surface px-4 py-2 text-sm font-semibold hover:bg-surface-muted"
          >
            Save draft
          </button>
          <button
            type="button"
            className="rounded-lg border border-danger bg-danger-soft px-4 py-2 text-sm font-semibold text-danger"
          >
            Cancel campaign
          </button>
          <button
            type="button"
            disabled
            aria-describedby="disabled-reason"
            className="cursor-not-allowed rounded-lg bg-surface-muted px-4 py-2 text-sm font-semibold text-muted-foreground"
          >
            Send
          </button>
          <p id="disabled-reason" className="self-center text-sm text-muted-foreground">
            Outside the 24-hour window: send an approved template instead.
          </p>
        </div>
        <ul className="flex flex-wrap gap-2" aria-label="Status badges">
          {BADGES.map((b) => (
            <li key={b.label} className={`rounded-full px-2.5 py-1 text-xs font-medium ${b.cls}`}>
              {b.label}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="shell">
        <h2 id="shell" className="text-xl font-semibold">
          App shell and inbox
        </h2>
        <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
          <div className="flex items-center justify-between bg-header px-4 py-2.5 text-header-foreground">
            <div className="flex items-center gap-2 font-semibold">
              <BrandMark /> Acme Retail
            </div>
            <span className="rounded-md bg-white/10 px-2 py-1 text-xs">Available ₹4,210.50</span>
          </div>
          <div className="grid min-h-96 md:grid-cols-[200px_260px_1fr]">
            <nav
              aria-label="Preview navigation"
              className="hidden border-r border-border bg-surface-muted p-2 md:block"
            >
              <ul className="space-y-1 text-sm">
                {NAV.map(({ icon: Icon, label, active }) => (
                  <li key={label}>
                    <span
                      className={`flex items-center gap-2 rounded-lg px-3 py-2 ${active ? 'bg-brand-soft font-semibold text-brand-soft-foreground' : 'text-muted-foreground'}`}
                    >
                      <Icon /> {label}
                    </span>
                  </li>
                ))}
              </ul>
            </nav>
            <ul aria-label="Conversations" className="border-r border-border text-sm">
              {[
                { n: 'Asha Verma', m: 'Has my order shipped?', t: '10:02', u: 2, active: true },
                { n: 'Rahul K', m: 'Thanks!', t: '09:41', u: 0 },
                {
                  n: '+91 98xxx xx456',
                  m: 'Last message failed',
                  t: 'Yesterday',
                  u: 0,
                  warn: true,
                },
              ].map((c) => (
                <li
                  key={c.n}
                  className={`flex gap-3 border-b border-border px-3 py-3 ${c.active ? 'bg-brand-soft/60' : ''}`}
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-full bg-surface-muted text-xs font-semibold">
                    {c.n.slice(0, 2)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex justify-between gap-2">
                      <span className="truncate font-medium">{c.n}</span>
                      <span className="text-xs text-muted-foreground">{c.t}</span>
                    </span>
                    <span
                      className={`flex justify-between gap-2 text-xs ${c.warn ? 'text-danger' : 'text-muted-foreground'}`}
                    >
                      <span className="truncate">{c.m}</span>
                      {c.u > 0 && (
                        <span className="rounded-full bg-brand px-1.5 text-[11px] font-semibold text-brand-foreground">
                          {c.u}
                        </span>
                      )}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            <div className="chat-canvas flex flex-col">
              <div className="flex flex-1 flex-col gap-2 p-4">
                <div className="bubble bubble-in">
                  Has my order shipped?<div className="bubble-meta">10:02</div>
                </div>
                <div className="bubble bubble-out">
                  Yes, it arrives tomorrow.
                  <div className="bubble-meta">
                    10:04 <DoubleTickIcon className="text-info" />
                  </div>
                </div>
                <div className="rounded-lg bg-note px-3 py-2 text-xs text-note-foreground">
                  Internal note — not sent to customer: check stock for size L.
                </div>
              </div>
              <div className="flex items-center gap-2 border-t border-border bg-surface p-2">
                <label htmlFor="preview-composer" className="sr-only">
                  Message
                </label>
                <input
                  id="preview-composer"
                  className="flex-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm"
                  placeholder="Type a message"
                />
                <button
                  type="button"
                  className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-brand-foreground"
                >
                  Send
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
