import { decide } from '@spectra/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getRequestContext } from '@/server/session';
import { ImportWizard } from './import-wizard';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Import contacts' };

/** J3 / CRM-003, CRM-005: CSV import with consent declaration and preview. */
export default async function ImportPage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready' || decide(r.ctx.tenant!.role, 'contacts.import').kind === 'deny')
    redirect('/app/contacts');
  return (
    <div className="space-y-6">
      <Link href="/app/contacts" className="text-sm font-semibold text-brand">
        ← All contacts
      </Link>
      <h1 className="text-2xl font-bold">Import contacts</h1>
      <ImportWizard />
    </div>
  );
}
