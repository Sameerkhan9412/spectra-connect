import { MockPaymentsProvider, RazorpayProvider, type PaymentsProvider } from '@spectra/payments';
import type { Connection, Model } from 'mongoose';
import type { OutboxModel } from '../jobs/outbox';
import type { CoreModels } from '../models';
import type { SecretBox } from '../secret-box';
import type { WebhookEventDoc } from '../whatsapp/models';
import { mockPaymentEmitter, mongoMockPaymentStore } from './mock';
import { registerBillingModels } from './models';
import type { BillingConfig, BillingDeps } from './wallet';

/** Settings the web app and the worker read from validated server configuration. */
export interface BillingSettings extends BillingConfig {
  provider: 'mock' | 'razorpay-test' | 'razorpay-live';
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
}

/**
 * Builds billing dependencies for a process (web or worker). The mock provider keeps its state in
 * MongoDB so both processes see the same simulated provider. Razorpay live mode is approval-gated
 * by configuration (PLAT-004, BR-024).
 */
export function createBillingDeps(args: {
  conn: Connection;
  core: CoreModels;
  outbox: OutboxModel;
  webhooks: Model<WebhookEventDoc>;
  box: SecretBox;
  now: () => Date;
  settings: BillingSettings;
  log?: BillingDeps['log'];
}): BillingDeps {
  const billing = registerBillingModels(args.conn);
  const s = args.settings;
  let payments: PaymentsProvider;
  if (s.provider === 'mock') {
    if (s.production) throw new Error('The mock payments provider is not allowed in production');
    payments = new MockPaymentsProvider(
      mongoMockPaymentStore(billing.MockPaymentState),
      mockPaymentEmitter(args.outbox, args.now),
      args.now,
    );
  } else {
    if (!s.razorpayKeyId || !s.razorpayKeySecret)
      throw new Error('Razorpay keys are not configured');
    payments = new RazorpayProvider({
      keyId: s.razorpayKeyId,
      keySecret: s.razorpayKeySecret,
      live: s.provider === 'razorpay-live',
    });
  }
  const { razorpayKeySecret } = s;
  const config: BillingConfig = {
    gstRateBps: s.gstRateBps,
    rechargeMinPaise: s.rechargeMinPaise,
    rechargeMaxPaise: s.rechargeMaxPaise,
    planPricePaise: s.planPricePaise,
    allowSyntheticPricing: s.allowSyntheticPricing,
    production: s.production,
    webhookSecret: s.webhookSecret,
    ...(s.priceChangeNoticeMs ? { priceChangeNoticeMs: s.priceChangeNoticeMs } : {}),
    ...(s.monitoring ? { monitoring: s.monitoring } : {}),
  };
  return {
    conn: args.conn,
    core: args.core,
    billing,
    outbox: args.outbox,
    webhooks: args.webhooks,
    payments,
    box: args.box,
    now: args.now,
    config: { ...config, ...(razorpayKeySecret ? { checkoutKeySecret: razorpayKeySecret } : {}) },
    ...(args.log ? { log: args.log } : {}),
  };
}
