import { describe, expect, it } from 'vitest';
import { pageCsp, securityHeaders } from './security-headers';

const names = (prod: boolean) => securityHeaders(prod).map((h) => h.key);

describe('securityHeaders (SEC-003)', () => {
  it('always sets the baseline headers', () => {
    expect(names(false)).toEqual(
      expect.arrayContaining([
        'X-Content-Type-Options',
        'X-Frame-Options',
        'Referrer-Policy',
        'Permissions-Policy',
        'Content-Security-Policy',
      ]),
    );
    const csp = securityHeaders(false).find((h) => h.key === 'Content-Security-Policy')?.value;
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('adds HSTS only in production', () => {
    expect(names(false)).not.toContain('Strict-Transport-Security');
    expect(names(true)).toContain('Strict-Transport-Security');
  });
});

describe('pageCsp (SEC-003, 5e-S09, 6d)', () => {
  const directive = (csp: string, name: string) =>
    csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';

  it('scripts need the request nonce; no unsafe-inline scripts; eval only in development', () => {
    const prod = pageCsp({ nonce: 'abc123', dev: false, razorpay: false });
    const script = directive(prod, 'script-src');
    expect(script).toContain("'nonce-abc123'");
    expect(script).toContain("'strict-dynamic'");
    expect(script).not.toContain('unsafe-inline');
    expect(script).not.toContain('unsafe-eval');
    expect(prod).toContain('upgrade-insecure-requests');
    expect(directive(pageCsp({ nonce: 'n', dev: true, razorpay: false }), 'script-src')).toContain(
      "'unsafe-eval'",
    );
    expect(directive(prod, 'frame-src')).toBe("frame-src 'none'");
    expect(prod).toContain("frame-ancestors 'none'");
    expect(prod).toContain("object-src 'none'");
  });

  it('allows Razorpay frames and calls only when Razorpay is configured', () => {
    const csp = pageCsp({ nonce: 'n', dev: false, razorpay: true });
    expect(directive(csp, 'frame-src')).toContain('https://api.razorpay.com');
    expect(directive(csp, 'connect-src')).toContain('https://api.razorpay.com');
    expect(directive(csp, 'script-src')).not.toContain('razorpay'); // via strict-dynamic only
    expect(pageCsp({ nonce: 'n', dev: false, razorpay: false })).not.toContain('razorpay');
  });

  it('allows the Cloudinary upload host for browser uploads only when Cloudinary is the store', () => {
    const on = pageCsp({ nonce: 'n', dev: false, razorpay: false, cloudinary: true });
    expect(directive(on, 'connect-src')).toContain('https://api.cloudinary.com');
    expect(directive(on, 'img-src')).not.toContain('cloudinary'); // files are read via our route
    expect(pageCsp({ nonce: 'n', dev: false, razorpay: false })).not.toContain('cloudinary');
  });
});
