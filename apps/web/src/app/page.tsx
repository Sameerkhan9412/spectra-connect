import { formatINR, paise } from '@spectra/billing-math';
import { ChatPreview } from '@/components/chat-preview';
import {
  BrandMark,
  ChartIcon,
  CheckIcon,
  ContactsIcon,
  InboxIcon,
  MegaphoneIcon,
  ShieldIcon,
  TemplateIcon,
  WalletIcon,
} from '@/components/icons';
import { serverConfig } from '@/lib/server-config';

export const dynamic = 'force-dynamic';

const FEATURES = [
  {
    icon: MegaphoneIcon,
    title: 'Campaigns',
    text: 'Send approved templates to consented audiences, scheduled in your timezone, with live delivery tracking.',
  },
  {
    icon: InboxIcon,
    title: 'Shared inbox',
    text: 'Your team answers customers together, with assignment, internal notes and the reply window always visible.',
  },
  {
    icon: TemplateIcon,
    title: 'Templates',
    text: 'Write, preview and submit message templates, and see approval status as it changes.',
  },
  {
    icon: ContactsIcon,
    title: 'Contacts and consent',
    text: 'Import contacts, record consent per message type, and honour opt-outs automatically.',
  },
  {
    icon: WalletIcon,
    title: 'Prepaid credits',
    text: 'See the cost before you send. Credits are reserved, then charged only for delivered messages.',
  },
  {
    icon: ChartIcon,
    title: 'Reports',
    text: 'Delivered, read, failed and unconfirmed messages are reported separately, never mixed up.',
  },
] as const;

/** Public landing page (PLAT-005 placeholder content; sign-up arrives in increment 5b). */
export default function HomePage() {
  const cfg = serverConfig();
  const testMode = cfg.WHATSAPP_PROVIDER === 'mock' || cfg.PAYMENTS_PROVIDER !== 'razorpay-live';
  const brand = cfg.BRAND_NAME;

  return (
    <>
      <header className="bg-header text-header-foreground">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <a href="#main" className="flex min-w-0 items-center gap-2 font-semibold">
            <span className="grid size-8 place-items-center rounded-lg bg-brand text-brand-foreground">
              <BrandMark />
            </span>
            <span>{brand}</span>
          </a>
          <nav aria-label="Main" className="flex shrink-0 items-center gap-1 text-sm">
            <a
              href="#features"
              className="hidden rounded-md px-3 py-2 text-header-muted hover:text-header-foreground sm:inline-block"
            >
              Features
            </a>
            <a
              href="#pricing"
              className="hidden rounded-md px-3 py-2 text-header-muted hover:text-header-foreground sm:inline-block"
            >
              Pricing
            </a>
            <a
              href="/login"
              className="rounded-md px-3 py-2 text-header-muted hover:text-header-foreground"
            >
              Sign in
            </a>
            <a
              href="/signup"
              className="ml-1 rounded-md bg-brand px-3 py-2 font-semibold text-brand-foreground hover:bg-brand-hover"
            >
              Get started
            </a>
          </nav>
        </div>
      </header>

      {testMode && (
        <div role="note" className="border-b border-border bg-warning-soft">
          <p className="mx-auto max-w-6xl px-4 py-2 text-sm text-warning">
            Test mode: messages go to the WhatsApp simulator. No real messages or payments.
          </p>
        </div>
      )}

      <main id="main">
        <section className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-12 md:grid-cols-2 md:py-20">
          <div>
            <p className="mb-3 inline-flex items-center gap-2 rounded-full bg-brand-soft px-3 py-1 text-xs font-medium text-brand-soft-foreground">
              <ShieldIcon width={14} height={14} /> Designed for the official WhatsApp Business
              Platform
            </p>
            <h1 className="text-4xl font-bold tracking-tight md:text-5xl">{brand}</h1>
            <p className="mt-4 max-w-xl text-lg text-muted-foreground">
              WhatsApp messaging for businesses: campaigns, a shared team inbox and prepaid message
              credits, with consent and costs visible before every send.
            </p>
            <ul className="mt-6 space-y-2 text-sm">
              {[
                'Consent and opt-out rules built in',
                'Costs shown before you send',
                'Built for teams, with roles and audit logs',
              ].map((item) => (
                <li key={item} className="flex items-center gap-2">
                  <CheckIcon className="text-success" width={18} height={18} />
                  {item}
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <a
                href="#pricing"
                className="rounded-lg bg-brand px-5 py-2.5 text-sm font-semibold text-brand-foreground shadow-sm hover:bg-brand-hover"
              >
                See pricing
              </a>
              <a
                href="#features"
                className="rounded-lg border border-border bg-surface px-5 py-2.5 text-sm font-semibold hover:bg-surface-muted"
              >
                Explore features
              </a>
            </div>
          </div>
          <div className="flex justify-center md:justify-end">
            <ChatPreview />
          </div>
        </section>

        <section
          id="features"
          aria-labelledby="features-title"
          className="border-t border-border bg-surface"
        >
          <div className="mx-auto max-w-6xl px-4 py-14">
            <h2 id="features-title" className="text-2xl font-bold">
              Everything your team needs on WhatsApp
            </h2>
            <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {FEATURES.map(({ icon: Icon, title, text }) => (
                <article key={title} className="rounded-xl border border-border bg-surface p-5">
                  <span className="grid size-10 place-items-center rounded-lg bg-brand-soft text-brand-soft-foreground">
                    <Icon />
                  </span>
                  <h3 className="mt-4 font-semibold">{title}</h3>
                  <p className="mt-1 text-sm text-muted-foreground">{text}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section
          id="pricing"
          aria-labelledby="pricing-title"
          className="mx-auto max-w-6xl px-4 py-14"
        >
          <h2 id="pricing-title" className="text-2xl font-bold">
            Simple pricing
          </h2>
          <div className="mt-6 max-w-md rounded-2xl border border-border bg-surface p-6 shadow-sm">
            <p className="text-sm font-medium text-muted-foreground">Business plan</p>
            <p className="mt-2 text-4xl font-bold">
              {formatINR(paise(199900))}
              <span className="ml-1 text-base font-normal text-muted-foreground">
                per month (excl. GST)
              </span>
            </p>
            <p className="mt-3 text-sm text-muted-foreground">
              Plus prepaid message credits. Message prices come from a versioned price list and are
              shown before every send.
            </p>
            <a
              href="/signup"
              className="mt-5 inline-flex rounded-lg bg-brand px-5 py-2.5 text-sm font-semibold text-brand-foreground hover:bg-brand-hover"
            >
              Create your account
            </a>
          </div>
        </section>
      </main>

      <footer className="border-t border-border bg-surface">
        <div className="mx-auto max-w-6xl px-4 py-6 text-sm text-muted-foreground">
          © {brand}. WhatsApp is a trademark of its owner; {brand} is not affiliated with or
          endorsed by it. Terms and privacy policy: pending legal review.
        </div>
      </footer>
    </>
  );
}
