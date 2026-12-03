'use server';

import {
  addContactsToGroup,
  createContact,
  createCustomField,
  createGroup,
  deleteCustomField,
  eraseContact,
  getImportJob,
  listMyExports,
  previewImport,
  previewSegment,
  recordOptIn,
  recordOptOut,
  requestExport,
  requestImportCommit,
  runWithContext,
  saveSegment,
  updateContact,
  type ConsentScope,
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
    if (err instanceof AppError) {
      const data: Record<string, string> = {};
      for (const [k, v] of Object.entries(err.details ?? {}))
        if (typeof v === 'string') data[k] = v;
      return {
        ok: false,
        code: err.code,
        message: err.message,
        ...(Object.keys(data).length ? { data } : {}),
      } as ActionResult;
    }
    if (err && typeof err === 'object' && 'digest' in err) throw err;
    (await getRuntime()).log.error({ err }, 'contact action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

const s = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};
const tags = (v: string) =>
  v
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
const scopes = (fd: FormData) =>
  fd.getAll('scopes').filter((x): x is string => typeof x === 'string') as ConsentScope[];

export async function createContactAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  let id = '';
  const res = await run(async () => {
    const { r, rt } = await ready();
    const out = await runWithContext(r.ctx, () =>
      createContact(rt.contacts, {
        phone: s(fd, 'phone'),
        ...(s(fd, 'name') ? { name: s(fd, 'name') } : {}),
        ...(s(fd, 'email') ? { email: s(fd, 'email') } : {}),
        tags: tags(s(fd, 'tags')),
      }),
    );
    id = out.contactId;
  });
  if (res.ok) redirect(`/app/contacts/${id}`);
  return res;
}

export async function updateContactAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const contactId = s(fd, 'contactId');
    await runWithContext(r.ctx, () =>
      updateContact(rt.contacts, {
        contactId,
        data: { name: s(fd, 'name'), email: s(fd, 'email'), tags: tags(s(fd, 'tags')) },
      }),
    );
    revalidatePath(`/app/contacts/${contactId}`);
    return { ok: true, message: 'Contact saved' };
  });
}

export async function optInAction(_p: ActionResult | null, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const contactId = s(fd, 'contactId');
    await runWithContext(r.ctx, () =>
      recordOptIn(rt.contacts, {
        contactId,
        data: {
          scopes: scopes(fd),
          source: 'manual',
          evidenceNote: s(fd, 'evidenceNote') || undefined,
        },
      }),
    );
    revalidatePath(`/app/contacts/${contactId}`);
    return { ok: true, message: 'Consent recorded' };
  });
}

export async function optOutAction(_p: ActionResult | null, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const contactId = s(fd, 'contactId');
    await runWithContext(r.ctx, () =>
      recordOptOut(rt.contacts, { contactId, ...(s(fd, 'note') ? { note: s(fd, 'note') } : {}) }),
    );
    revalidatePath(`/app/contacts/${contactId}`);
    return {
      ok: true,
      message: 'Opt-out recorded. This number will not receive business-initiated messages.',
    };
  });
}

export async function eraseContactAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  const res = await run(async () => {
    const { r, rt } = await ready();
    if (s(fd, 'confirm') !== 'ERASE')
      throw new AppError('VALIDATION_FAILED', 'Type ERASE to confirm');
    await runWithContext(r.ctx, () => eraseContact(rt.contacts, { contactId: s(fd, 'contactId') }));
  });
  if (res.ok) redirect('/app/contacts?erased=1');
  return res;
}

export type ImportPreviewResult =
  | ActionResult
  | {
      ok: true;
      preview: {
        jobId: string;
        counts: Record<string, number>;
        errors: { row: number; reason: string }[];
        mapping: Record<string, string | undefined>;
        overQuota: boolean;
        remaining: number;
      };
    };

export async function previewImportAction(
  _p: ImportPreviewResult | null,
  fd: FormData,
): Promise<ImportPreviewResult> {
  try {
    const { r, rt } = await ready();
    const file = fd.get('file');
    if (!(file instanceof File) || file.size === 0)
      throw new AppError('VALIDATION_FAILED', 'Choose a CSV file');
    if (file.size > 10 * 1024 * 1024)
      throw new AppError('VALIDATION_FAILED', 'The file is larger than 10 MB');
    const sc = scopes(fd);
    const consent = sc.length
      ? {
          scopes: sc,
          source: (s(fd, 'consentSource') || 'form') as 'form',
          date: s(fd, 'consentDate') || undefined,
          evidenceNote: s(fd, 'evidenceNote') || undefined,
        }
      : null;
    const preview = await runWithContext(r.ctx, async () =>
      previewImport(rt.contacts, {
        fileName: file.name.slice(0, 200),
        csv: await file.text(),
        consent,
      }),
    );
    return { ok: true, preview };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, code: err.code, message: err.message };
    (await getRuntime()).log.error({ err }, 'import preview failed');
    return { ok: false, code: 'INTERNAL', message: 'We could not read this file.' };
  }
}

/** Queues the import for the worker (5d); the wizard then polls `importStatusAction`. */
export async function commitImportAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const jobId = s(fd, 'jobId');
    await runWithContext(r.ctx, () =>
      requestImportCommit(rt.contacts, {
        jobId,
        duplicatePolicy: s(fd, 'duplicatePolicy') === 'update' ? 'update' : 'skip',
      }),
    );
    return { ok: true, message: 'Import started', data: { jobId } };
  });
}

export type ImportStatus = {
  status: string;
  counts?: Record<string, number>;
  failureReason?: string;
};

export async function importStatusAction(jobId: string): Promise<ImportStatus> {
  try {
    const { r, rt } = await ready();
    const job = await runWithContext(r.ctx, () => getImportJob(rt.contacts, String(jobId)));
    if (job.status === 'completed') revalidatePath('/app/contacts');
    return {
      status: job.status,
      counts: job.counts,
      ...(job.failureReason ? { failureReason: job.failureReason } : {}),
    };
  } catch (err) {
    return {
      status: 'failed',
      failureReason: err instanceof AppError ? err.message : 'Unavailable',
    };
  }
}

export type ExportRow = {
  id: string;
  status: string;
  rows: number;
  createdAt: string;
  failureReason?: string;
};

export async function requestExportAction(): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () => requestExport(rt.contacts));
    return { ok: true, message: 'Preparing your export…' };
  });
}

export async function listExportsAction(): Promise<ExportRow[]> {
  try {
    const { r, rt } = await ready();
    const rows = await runWithContext(r.ctx, () => listMyExports(rt.contacts));
    return rows.map((e) => ({
      id: e.id,
      status: e.status,
      rows: e.rows,
      createdAt: e.createdAt.toISOString(),
      ...(e.failureReason ? { failureReason: e.failureReason } : {}),
    }));
  } catch {
    return [];
  }
}

export async function createGroupAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () => createGroup(rt.contacts, { name: s(fd, 'name') }));
    revalidatePath('/app/contacts/organize');
    return { ok: true, message: 'Group created' };
  });
}

export async function addToGroupAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const ids = fd.getAll('contactIds').filter((x): x is string => typeof x === 'string');
    const out = await runWithContext(r.ctx, () =>
      addContactsToGroup(rt.contacts, { groupId: s(fd, 'groupId'), contactIds: ids }),
    );
    revalidatePath('/app/contacts');
    return { ok: true, message: `Added ${out.added} contact(s) to the group` };
  });
}

function segmentFilterFrom(fd: FormData) {
  const scope = s(fd, 'consentScope');
  const status = s(fd, 'consentStatus');
  return {
    ...(s(fd, 'tags') ? { tags: tags(s(fd, 'tags')) } : {}),
    ...(s(fd, 'groupId') ? { groupIds: [s(fd, 'groupId')] } : {}),
    ...(scope && status ? { consent: { scope, status } } : {}),
  };
}

export async function previewSegmentAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const out = await runWithContext(r.ctx, () =>
      previewSegment(rt.contacts, segmentFilterFrom(fd)),
    );
    return {
      ok: true,
      message: `${out.count} matching contact(s)`,
      data: { count: String(out.count) },
    };
  });
}

export async function saveSegmentAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () =>
      saveSegment(rt.contacts, { name: s(fd, 'name'), filter: segmentFilterFrom(fd) }),
    );
    revalidatePath('/app/contacts/organize');
    return { ok: true, message: 'Segment saved' };
  });
}

export async function createCustomFieldAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    const options = s(fd, 'options')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    await runWithContext(r.ctx, () =>
      createCustomField(rt.contacts, {
        key: s(fd, 'key'),
        label: s(fd, 'label'),
        type: s(fd, 'type'),
        ...(options.length ? { options } : {}),
      }),
    );
    revalidatePath('/app/contacts/organize');
    return { ok: true, message: 'Field added' };
  });
}

export async function deleteCustomFieldAction(
  _p: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  return run(async () => {
    const { r, rt } = await ready();
    await runWithContext(r.ctx, () => deleteCustomField(rt.contacts, { key: s(fd, 'key') }));
    revalidatePath('/app/contacts/organize');
    return { ok: true, message: 'Field deleted' };
  });
}
