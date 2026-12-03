import { formatINR, paise } from '@spectra/billing-math';
import { serverConfig } from '@/lib/server-config';

export const dynamic = 'force-dynamic';

/** Phase 4 placeholder landing page; the real public site is built in Phase 5 (PLAT-005). */
export default function HomePage() {
  const cfg = serverConfig();
  const testMode = cfg.WHATSAPP_PROVIDER === 'mock' || cfg.PAYMENTS_PROVIDER !== 'razorpay-live';

  return (
    <>
      {testMode && (
        <div role="note" className="banner">
          Test mode: messages go to the WhatsApp simulator. No real messages or payments.
        </div>
      )}
      <main id="main" className="container">
        <h1>{cfg.BRAND_NAME}</h1>
        <p>WhatsApp messaging for businesses: campaigns, shared inbox and prepaid credits.</p>
        <p>
          Plan: {formatINR(paise(199900))} per month <span className="muted">(excl. GST)</span>
        </p>
        <p className="muted">
          Foundation build. Sign-up and the dashboard arrive in the next phase.
        </p>
      </main>
    </>
  );
}
