/**
 * Baseline security headers (SEC-003). A nonce-based script CSP is added with the
 * middleware in Phase 5; this baseline already blocks framing, plugins and base-URI tricks.
 */
export function securityHeaders(production: boolean): { key: string; value: string }[] {
  const headers = [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    {
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), payment=(self)',
    },
    {
      key: 'Content-Security-Policy',
      value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
    },
  ];
  if (production) {
    headers.push({
      key: 'Strict-Transport-Security',
      value: 'max-age=63072000; includeSubDomains',
    });
  }
  return headers;
}

/**
 * Razorpay Checkout hosts (6d, 5e-S09). Razorpay publishes no CSP list; these come from the
 * checkout script URL in its integration guide (checkout.razorpay.com) and the hosts its checkout
 * is observed to use (api.razorpay.com frame, cdn and static assets). [VERIFY in the 6d test-mode
 * checkout session: any host the browser console reports as blocked is reviewed and added here.]
 */
export const RAZORPAY_CSP = {
  frame: ['https://api.razorpay.com', 'https://checkout.razorpay.com'],
  connect: ['https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
  img: ['https://cdn.razorpay.com', 'https://checkout-static-next.razorpay.com'],
} as const;

/** The only Cloudinary host the browser talks to: signed uploads. Files are read via our own route. */
export const CLOUDINARY_UPLOAD_HOST = 'https://api.cloudinary.com';

/**
 * Per-request page CSP (SEC-003, 6d). Scripts run only with this request's nonce; with
 * `'strict-dynamic'` a nonced script may load others (Next.js chunks, Razorpay's checkout.js),
 * so no host list is needed for scripts. Inline styles stay allowed (theme tokens and style
 * attributes); they cannot run code.
 */
export function pageCsp(opts: {
  nonce: string;
  dev: boolean;
  razorpay: boolean;
  /** Browser uploads go straight to Cloudinary's upload API (found in the 6e browser test). */
  cloudinary?: boolean;
}): string {
  const rz = opts.razorpay;
  const list = (base: string[], extra: readonly string[]) =>
    [...base, ...(rz ? extra : [])].join(' ');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${opts.nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${list(["'self'", 'blob:', 'data:'], RAZORPAY_CSP.img)}`,
    "font-src 'self'",
    `connect-src ${list(["'self'", ...(opts.cloudinary ? [CLOUDINARY_UPLOAD_HOST] : [])], RAZORPAY_CSP.connect)}`,
    `frame-src ${rz ? RAZORPAY_CSP.frame.join(' ') : "'none'"}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(opts.dev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');
}
