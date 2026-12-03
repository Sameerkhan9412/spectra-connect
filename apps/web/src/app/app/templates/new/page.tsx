import { decide } from '@spectra/core';
import { META_TEMPLATE_LIMITS } from '@spectra/whatsapp';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getRequestContext } from '@/server/session';
import { TemplateEditor } from '../template-editor';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'New template' };

export default async function NewTemplatePage() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') redirect('/app');
  if (decide(r.ctx.tenant!.role, 'templates.manage').kind !== 'allow') redirect('/app/templates');
  return (
    <div className="space-y-6">
      <div>
        <Link href="/app/templates" className="text-sm text-brand hover:underline">
          ← Templates
        </Link>
        <h1 className="mt-2 text-2xl font-bold">New template</h1>
      </div>
      <TemplateEditor limits={META_TEMPLATE_LIMITS} />
    </div>
  );
}
