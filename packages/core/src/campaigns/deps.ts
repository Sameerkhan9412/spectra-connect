import type { ProviderAccountRef, WhatsAppProvider } from '@spectra/whatsapp';
import type { ClientSession, Connection, Types } from 'mongoose';
import type { BillingDeps } from '../billing/wallet';
import type { ContactsDeps } from '../contacts/service';
import type { OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { WhatsAppModels } from '../whatsapp/models';
import type { RateLimitModels } from '../ratelimit/shared';
import type { CampaignModels } from './models';

export interface CampaignDeps {
  conn: Connection;
  core: CoreModels;
  contacts: ContactsDeps;
  wa: WhatsAppModels;
  billing: BillingDeps;
  campaigns: CampaignModels;
  outbox: OutboxModel;
  provider: WhatsAppProvider;
  providerName: 'mock' | 'meta-cloud';
  now: () => Date;
  /**
   * Shared limits (6c, D-074): the per-number send rate (WA-011) holds across all workers.
   * Without it the rate is enforced per process only.
   */
  limits?: RateLimitModels;
  log?: BillingDeps['log'];
  /** Batch size of the runner (LLD §8, default 50). */
  batchSize?: number;
  /**
   * Realtime notification inside the caller's transaction (5g inbox, ADR-005). Events carry IDs
   * only; clients refetch through authorized reads.
   */
  realtime?: (
    session: ClientSession | null,
    organizationId: Types.ObjectId,
    event: {
      kind: string;
      conversationId?: Types.ObjectId | undefined;
      messageId?: Types.ObjectId;
    },
  ) => Promise<void>;
  /** Delay before mock status webhooks are delivered (ms). */
  mockStatusDelayMs?: number;
  /** Media (5h), set by the media factory: only scanned, available files are ever sent. */
  media?: CampaignMediaHooks;
}

export interface CampaignMediaHooks {
  /** The asset when it may be sent (available, same organization, allowed category/kind). */
  sendable(
    organizationId: Types.ObjectId,
    assetId: string,
    allowed: {
      categories: readonly ('library' | 'attachment' | 'inbound')[];
      kinds?: readonly string[];
    },
  ): Promise<{ kind: string; originalName: string; ext: string } | null>;
  /** Current statuses of assets (for message views). */
  statuses(organizationId: Types.ObjectId, assetIds: string[]): Promise<Map<string, string>>;
  /** Provider media ID for the asset on a number (uploaded and cached, MEDIA-007). */
  providerMediaId(
    organizationId: Types.ObjectId,
    assetId: string,
    numberId: Types.ObjectId,
    acc: ProviderAccountRef,
  ): Promise<string>;
}
