import { describe, expect, it } from 'vitest';
import { securityHeaders } from './security-headers';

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
