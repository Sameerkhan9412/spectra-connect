import type { WhatsAppProvider } from '@spectra/whatsapp';
import type { Connection } from 'mongoose';
import type { BillingDeps } from '../billing/wallet';
import type { ContactsDeps } from '../contacts/service';
import type { OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { WhatsAppModels } from '../whatsapp/models';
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
  log?: BillingDeps['log'];
  /** Batch size of the runner (LLD §8, default 50). */
  batchSize?: number;
  /** Delay before mock status webhooks are delivered (ms). */
  mockStatusDelayMs?: number;
}
