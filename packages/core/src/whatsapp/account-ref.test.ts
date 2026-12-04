import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSecretBox } from '../secret-box';
import { providerAccountRef } from './account-ref';

describe('providerAccountRef (WA-005, 6b)', () => {
  it('decrypts the stored token in memory for the adapter; absent token stays absent', () => {
    const box = createSecretBox({ id: 't', key: randomBytes(32) });
    const enc = box.encrypt('EAAtest-token');
    expect(enc).not.toContain('EAAtest-token');
    expect(
      providerAccountRef(box, 'meta-cloud', { wabaId: '1', accessTokenEnc: enc }, '2'),
    ).toEqual({
      provider: 'meta-cloud',
      wabaId: '1',
      phoneNumberId: '2',
      accessToken: 'EAAtest-token',
    });
    expect(providerAccountRef(box, 'mock', { wabaId: '1' }, '2')).toEqual({
      provider: 'mock',
      wabaId: '1',
      phoneNumberId: '2',
    });
    expect(providerAccountRef(undefined, 'mock', null)).toEqual({ provider: 'mock', wabaId: '' });
    // 6b-S06: the stored provider wins over the configured one.
    expect(providerAccountRef(box, 'meta-cloud', { wabaId: '1', provider: 'mock' }).provider).toBe(
      'mock',
    );
    // 6b-S10: an undecryptable token is left out instead of throwing.
    expect(
      providerAccountRef(box, 'meta-cloud', { wabaId: '1', accessTokenEnc: 'garbage' }),
    ).toEqual({ provider: 'meta-cloud', wabaId: '1' });
  });
});
