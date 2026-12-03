'use server';

import {
  connectMockNumber,
  createTemplate,
  deleteTemplate,
  disconnectNumber,
  getTemplate,
  refreshNumberHealth,
  runWithContext,
  submitTemplate,
  syncTemplates,
  updateTemplate,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import type { ActionResult } from './actions';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

async function ready() {
  const r = await getRequestContext();
  if (r.kind !== 'ready') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
  return { r, rt: await getRuntime() };
}

async function run(fn: () => Promise<ActionResult | void>): Promise<ActionResult> {
  try {
    return (await fn()) ?? { ok: true };
  } catch (err) {
    if (err instanceof AppError)
      return { ok: false, code: err.code, message: err.message } as ActionResult;
    if (err && typeof err === 'object' && 'digest' in err) throw err; // redirects
    (await getRuntime()).log.error({ err }, 'whatsapp action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

const s = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};

export async function connectMockNumberAction(): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () => connectMockNumber(rt.whatsapp));
    revalidatePath('/app/settings/whatsapp');
    return { ok: true, message: 'Test number connected' };
  });
}

export async function refreshHealthAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () =>
      refreshNumberHealth(rt.whatsapp, { numberId: s(fd, 'numberId') }),
    );
    revalidatePath('/app/settings/whatsapp');
    return { ok: true, message: 'Health refreshed' };
  });
}

export async function disconnectNumberAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const res = await run(async () => {
    const { r, rt } = await ready();
    if (s(fd, 'confirm') !== 'DISCONNECT')
      throw new AppError('VALIDATION_FAILED', 'Type DISCONNECT to confirm');
    await runWithContext(r.ctx, () =>
      disconnectNumber(rt.whatsapp, { numberId: s(fd, 'numberId') }),
    );
    revalidatePath('/app/settings/whatsapp');
  });
  // The number's card disappears, so the confirmation is shown by the page itself.
  if (res.ok) redirect('/app/settings/whatsapp?disconnected=1');
  return res;
}

/** Builds our template definition from the editor form; the server validates it (TPL-001). */
function templateFromForm(fd: FormData) {
  const headerType = s(fd, 'headerType');
  const examples = fd
    .getAll('examples')
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim());
  const buttons = [0, 1, 2]
    .map((i) => ({
      type: s(fd, `button${i}Type`),
      text: s(fd, `button${i}Text`),
      value: s(fd, `button${i}Value`),
    }))
    .filter((b) => b.type && b.text)
    .map((b) =>
      b.type === 'url'
        ? { type: 'url', text: b.text, url: b.value }
        : b.type === 'phone'
          ? { type: 'phone', text: b.text, phone: b.value }
          : { type: 'quick_reply', text: b.text },
    );
  return {
    name: s(fd, 'name'),
    language: s(fd, 'language'),
    category: s(fd, 'category'),
    ...(headerType === 'text' && s(fd, 'headerText')
      ? { header: { type: 'text', text: s(fd, 'headerText') } }
      : headerType === 'image' || headerType === 'video' || headerType === 'document'
        ? {
            header: {
              type: headerType,
              ...(s(fd, 'headerMediaRef') ? { mediaRef: s(fd, 'headerMediaRef') } : {}),
            },
          }
        : {}),
    body: s(fd, 'body'),
    ...(s(fd, 'footer') ? { footer: s(fd, 'footer') } : {}),
    ...(buttons.length ? { buttons } : {}),
    ...(examples.length ? { examples } : {}),
  };
}

export async function saveTemplateAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  let id = s(fd, 'templateId');
  const res = await run(async () => {
    const { r, rt } = await ready();
    const data = templateFromForm(fd);
    if (id) {
      await runWithContext(r.ctx, () => updateTemplate(rt.whatsapp, { templateId: id, data }));
    } else {
      id = (await runWithContext(r.ctx, () => createTemplate(rt.whatsapp, data))).templateId;
    }
    revalidatePath('/app/templates');
  });
  if (res.ok) redirect(`/app/templates/${id}?saved=1`);
  return res;
}

export async function submitTemplateAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const templateId = s(fd, 'templateId');
    await runWithContext(r.ctx, () => submitTemplate(rt.whatsapp, { templateId }));
    revalidatePath(`/app/templates/${templateId}`);
    return {
      ok: true,
      message: 'Submitted for review. The result usually arrives within minutes.',
    };
  });
}

export async function deleteTemplateAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const res = await run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () =>
      deleteTemplate(rt.whatsapp, { templateId: s(fd, 'templateId') }),
    );
    revalidatePath('/app/templates');
  });
  if (res.ok) redirect('/app/templates?deleted=1');
  return res;
}

export async function syncTemplatesAction(): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const out = await runWithContext(r.ctx, () => syncTemplates(rt.whatsapp));
    revalidatePath('/app/templates');
    return {
      ok: true,
      message: `Synced: ${out.added} added, ${out.updated} updated${out.conflicts ? `, ${out.conflicts} skipped (same name as a local template, or invalid)` : ''}`,
    };
  });
}

export async function templateStatusAction(templateId: string): Promise<string> {
  try {
    const { r, rt } = await ready();
    const t = await runWithContext(r.ctx, () => getTemplate(rt.whatsapp, String(templateId)));
    return t.status;
  } catch {
    return 'unknown';
  }
}
