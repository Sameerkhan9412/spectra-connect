'use server';

import {
  addNote,
  assignConversation,
  deleteQuickReply,
  getConversation,
  listConversations,
  listQuickReplies,
  runWithContext,
  saveQuickReply,
  sendReply,
  sendTemplate,
  setConversationStatus,
  simulateCustomerMessage,
  templateOptions,
  type ConversationView,
} from '@spectra/core';
import { AppError } from '@spectra/shared-types';
import { getRuntime } from './runtime';
import { getRequestContext } from './session';

/** Inbox server actions (INBOX-*, MSG-009). All checks happen in @spectra/core. */

type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

async function attempt<T>(
  fn: (rt: Awaited<ReturnType<typeof getRuntime>>) => Promise<T>,
): Promise<Result<T>> {
  try {
    const r = await getRequestContext();
    if (r.kind !== 'ready') throw new AppError('UNAUTHENTICATED', 'Please sign in again');
    const rt = await getRuntime();
    return { ok: true, value: await runWithContext(r.ctx, () => fn(rt)) };
  } catch (err) {
    if (err instanceof AppError && err.code !== 'INTERNAL')
      return { ok: false, code: err.code, message: err.message };
    (await getRuntime()).log.error({ err }, 'inbox action failed');
    return { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
  }
}

export type ConversationList = Awaited<ReturnType<typeof listConversations>>;
export type TemplateOptions = Awaited<ReturnType<typeof templateOptions>>;

export async function listConversationsAction(filter: unknown): Promise<Result<ConversationList>> {
  return attempt((rt) => listConversations(rt.inbox, filter));
}

export async function conversationAction(id: string): Promise<Result<ConversationView>> {
  return attempt((rt) => getConversation(rt.inbox, typeof id === 'string' ? id : ''));
}

export async function replyAction(
  conversationId: string,
  text: string,
  clientRequestKey: string,
  mediaAssetId?: string,
) {
  return attempt((rt) =>
    sendReply(rt.inbox, {
      conversationId,
      text,
      clientRequestKey,
      ...(typeof mediaAssetId === 'string' && mediaAssetId ? { mediaAssetId } : {}),
    }),
  );
}

export async function templateOptionsAction(contactId: string): Promise<Result<TemplateOptions>> {
  return attempt((rt) => templateOptions(rt.inbox, typeof contactId === 'string' ? contactId : ''));
}

export async function sendTemplateAction(input: {
  contactId: string;
  templateId: string;
  params: string[];
  clientRequestKey: string;
}) {
  return attempt((rt) => sendTemplate(rt.inbox, input));
}

export async function assignAction(conversationId: string, assigneeId: string | null) {
  return attempt((rt) => assignConversation(rt.inbox, { conversationId, assigneeId }));
}

export async function statusAction(
  conversationId: string,
  status: 'open' | 'pending' | 'resolved',
) {
  return attempt((rt) => setConversationStatus(rt.inbox, { conversationId, status }));
}

export async function noteAction(conversationId: string, body: string) {
  return attempt((rt) => addNote(rt.inbox, { conversationId, body }));
}

export async function quickRepliesAction() {
  return attempt((rt) => listQuickReplies(rt.inbox));
}

export async function saveQuickReplyAction(shortcut: string, body: string) {
  return attempt((rt) => saveQuickReply(rt.inbox, { shortcut, body }));
}

export async function deleteQuickReplyAction(shortcut: string) {
  return attempt((rt) => deleteQuickReply(rt.inbox, shortcut));
}

/** Development only (mock provider): a customer writes in. */
export async function simulateMessageAction(phone: string, text: string, name: string) {
  return attempt((rt) =>
    simulateCustomerMessage(rt.inbox, { phone, text, ...(name.trim() ? { name } : {}) }),
  );
}
