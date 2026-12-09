import { trusted } from '@spectra/database';
import type { MediaStorage, Scanner } from '@spectra/media';
import { Types } from 'mongoose';
import type { CampaignDeps } from '../campaigns/deps';
import type { InboxDeps } from '../inbox/service';
import { publishInTxn } from '../inbox/service';
import type { WhatsAppDeps } from '../whatsapp/service';
import { registerMediaModels } from './models';
import { providerMediaIdFor, sendableAsset, type MediaDeps } from './service';

/**
 * Builds media dependencies and wires the send-side hooks used by the inbox, single sends and
 * campaigns (only scanned, available files can ever be sent) and the template header check.
 */
export function createMediaDeps(
  wa: WhatsAppDeps,
  c: CampaignDeps,
  inbox: InboxDeps | null,
  opts: {
    storage: MediaStorage;
    scanner: Scanner;
    env: string;
    quotaBytes: number;
    storageMaxBytes: number;
    log?: MediaDeps['log'];
  },
): MediaDeps {
  // Defence in depth behind the configuration check (R58): a simulated scanner can never stand
  // between customer files and "available" in staging or production.
  if ((opts.env === 'production' || opts.env === 'staging') && opts.scanner.name === 'mock') {
    throw new Error('The simulated scanner is not allowed in staging or production');
  }
  const deps: MediaDeps = {
    conn: wa.conn,
    core: wa.core,
    media: registerMediaModels(wa.conn),
    wa: wa.wa,
    campaigns: c.campaigns,
    billing: c.billing,
    outbox: wa.outbox,
    storage: opts.storage,
    scanner: opts.scanner,
    provider: wa.provider,
    providerName: wa.providerName,
    now: wa.now,
    env: opts.env,
    quotaBytes: opts.quotaBytes,
    storageMaxBytes: opts.storageMaxBytes,
    ...(opts.log ? { log: opts.log } : {}),
    ...(inbox ? { realtime: (s, org, ev) => publishInTxn(inbox, s, org, ev) } : {}),
  };
  c.media = {
    sendable: async (org, id, allowed) => {
      const a = await sendableAsset(deps, org, id, allowed);
      return a ? { kind: a.kind, originalName: a.originalName, ext: a.ext } : null;
    },
    statuses: async (org, ids) => {
      const valid = ids.filter((i) => Types.ObjectId.isValid(i)).map((i) => new Types.ObjectId(i));
      if (valid.length === 0) return new Map();
      const rows = await deps.media.MediaAsset.find(
        { organizationId: org, _id: trusted({ $in: valid }) },
        { status: 1 },
      ).lean();
      return new Map(rows.map((r) => [r._id.toString(), r.status]));
    },
    providerMediaId: (org, id, numberId, acc) => providerMediaIdFor(deps, org, id, numberId, acc),
  };
  // TPL-005: a media header must point at an available library file of the same kind.
  wa.hooks = {
    ...wa.hooks,
    headerMediaOk: async (org, ref, type) =>
      !!(await sendableAsset(deps, org, ref, { categories: ['library'], kinds: [type] })),
  };
  return deps;
}
