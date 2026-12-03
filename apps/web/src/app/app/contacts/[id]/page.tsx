import { decide, getContact, runWithContext } from '@spectra/core';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ConsentBadges } from '@/components/consent';
import { Card } from '@/components/ui';
import { getRuntime } from '@/server/runtime';
import { getRequestContext } from '@/server/session';
import { ConsentForms, EditContactForm, EraseContact } from './contact-client';
import { SendTemplateCard } from './send-template';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Contact' };

const DATE = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});
const SOURCE: Record<string, string> = {
  import: 'Import',
  manual: 'Recorded by team',
  inbound: 'WhatsApp message',
  form: 'Form',
  api: 'API',
};

/** UX_SPEC §5.5 contact detail (CRM-001, CRM-008, CRM-009, CRM-013). */
export default async function ContactPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  const rt = await getRuntime();
  const contact = await runWithContext(r.ctx, () => getContact(rt.contacts, id)).catch(() => null);
  if (!contact) notFound();
  const role = r.ctx.tenant!.role;
  const canEdit = decide(role, 'contacts.edit').kind === 'allow';
  const canConsent = decide(role, 'contacts.record_consent').kind !== 'deny';
  const canOptOut = decide(role, 'contacts.record_opt_out').kind !== 'deny';
  const canErase = decide(role, 'contacts.erase').kind === 'allow';
  // MSG-009 (support agents: only contacts in conversations, checked server-side).
  const canSendTemplate = decide(role, 'messages.send_single').kind !== 'deny' && !!contact.phone;
  const optedOut = Object.values(contact.consent).every((v) => v === 'opted_out');

  return (
    <div className="space-y-6">
      <Link href="/app/contacts" className="text-sm font-semibold text-brand">
        ← All contacts
      </Link>
      <div>
        <h1 className="text-2xl font-bold">{contact.name || contact.phone}</h1>
        <p className="text-sm text-muted-foreground">
          {contact.phone}
          {contact.email ? ` · ${contact.email}` : ''}
        </p>
      </div>
      {optedOut && (
        <div role="note" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
          This contact opted out. Business-initiated messages are blocked; you can only reply after
          they message you.
        </div>
      )}
      {canSendTemplate && (
        <Card>
          <h2 className="font-semibold">Message this contact</h2>
          <SendTemplateCard contactId={contact.id} />
        </Card>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2 className="font-semibold">Consent</h2>
          <div className="mt-3">
            <ConsentBadges consent={contact.consent} />
          </div>
          {(canConsent || canOptOut) && (
            <ConsentForms
              contactId={contact.id}
              canConsent={canConsent}
              canOptOut={canOptOut && !optedOut}
            />
          )}
        </Card>
        <Card>
          <h2 className="font-semibold">Details</h2>
          {canEdit ? (
            <EditContactForm
              contactId={contact.id}
              name={contact.name}
              email={contact.email}
              tags={contact.tags.join(', ')}
            />
          ) : (
            <dl className="mt-3 space-y-1 text-sm">
              <div>
                <dt className="inline text-muted-foreground">Tags: </dt>
                <dd className="inline">{contact.tags.join(', ') || '—'}</dd>
              </div>
            </dl>
          )}
        </Card>
      </div>
      <Card>
        <h2 className="font-semibold">Consent history</h2>
        {contact.history.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">No consent recorded yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-border text-sm">
            {contact.history.map((h, i) => (
              <li key={i} className="flex flex-wrap justify-between gap-2 py-2">
                <span>
                  <strong className="capitalize">{h.scope}</strong>: {h.status.replace('_', ' ')} ·{' '}
                  {SOURCE[h.source] ?? h.source}
                  {h.evidenceNote ? ` · “${h.evidenceNote}”` : ''}
                </span>
                <span className="text-xs text-muted-foreground">{DATE.format(h.at)} IST</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canErase && (
        <Card className="border-danger">
          <h2 className="font-semibold text-danger">Erase contact</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Removes name, email, phone, tags and custom fields now. The number stays on the
            do-not-message list and minimal consent evidence is kept. This cannot be undone.
          </p>
          <EraseContact contactId={contact.id} />
        </Card>
      )}
    </div>
  );
}
