import { NextResponse, type NextRequest } from 'next/server';
import { pageCsp } from './lib/security-headers';

/**
 * Nonce-based Content Security Policy for every page (SEC-003, 5e-S09, 6d). A fresh nonce per
 * request; Next.js reads it from the request's CSP header and applies it to its own scripts.
 * Razorpay hosts are allowed only when a Razorpay provider is configured.
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = pageCsp({
    nonce,
    dev: process.env.NODE_ENV === 'development',
    razorpay: (process.env.PAYMENTS_PROVIDER ?? 'mock').startsWith('razorpay'),
    cloudinary: process.env.MEDIA_STORAGE === 'cloudinary',
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
