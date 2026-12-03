import { describe, expect, it } from 'vitest';
import { isSafeRelativePath, safeNext } from './safe-path';

describe('safeNext (5b R2 open redirect)', () => {
  it.each(['/app', '/app/settings/team', '/invite/abc?x=1'])('accepts %s', (p) => {
    expect(isSafeRelativePath(p)).toBe(true);
  });

  it.each([
    '//evil.com',
    '/\t/evil.com',
    '/\n/evil.com',
    '/\\evil.com',
    'https://evil.com',
    'javascript:alert(1)',
    '',
    null,
    undefined,
    '/%09/evil.com'.replace('%09', '\t'),
  ])('rejects %j', (p) => {
    expect(isSafeRelativePath(p)).toBe(false);
    expect(safeNext(p)).toBe('/app');
  });
});
