import { describe, expect, it } from 'vitest';
import { checkMongoTarget, redactUris, withDatabase } from './target-guard';

const SRV = 'mongodb+srv://user:PASSWORD@cluster0.abcd.mongodb.net';

describe('checkMongoTarget (6c)', () => {
  it('accepts the dev and test databases and reports only host and name', () => {
    expect(checkMongoTarget(`${SRV}/spectra_dev?retryWrites=true&w=majority`, 'dev')).toEqual({
      host: 'cluster0.abcd.mongodb.net',
      dbName: 'spectra_dev',
      local: false,
    });
    expect(checkMongoTarget(`${SRV}/spectra_test`, 'test').dbName).toBe('spectra_test');
  });

  it('refuses a missing or wrong database name for the target', () => {
    expect(() => checkMongoTarget(`${SRV}/?retryWrites=true`, 'dev')).toThrow(/no database name/);
    expect(() => checkMongoTarget(`${SRV}/spectra_dev`, 'test')).toThrow(/spectra_test/);
    expect(() => checkMongoTarget(`${SRV}/spectra_test`, 'dev')).toThrow(/must not be a test/);
    expect(() => checkMongoTarget(`${SRV}/admin`, 'test')).toThrow(/spectra_test/);
    expect(() => checkMongoTarget(`${SRV}/admin`, 'dev')).toThrow(/cannot be used/);
    // D-075: the owner's own dev database name is accepted
    expect(checkMongoTarget(`${SRV}/spectra-saas`, 'dev').dbName).toBe('spectra-saas');
  });

  it('refuses options that switch off certificate checks, and plain connections to the cloud', () => {
    expect(() =>
      checkMongoTarget(`${SRV}/spectra_dev?tlsAllowInvalidCertificates=true`, 'dev'),
    ).toThrow(/certificate/);
    expect(() => checkMongoTarget(`${SRV}/spectra_dev?tlsInsecure=true`, 'dev')).toThrow(
      /certificate/,
    );
    expect(() => checkMongoTarget(`${SRV}/spectra_dev?tls=false`, 'dev')).toThrow(/TLS/);
    expect(() => checkMongoTarget('mongodb://u:p@db.example.net:27017/spectra_dev', 'dev')).toThrow(
      /TLS/,
    );
    expect(
      checkMongoTarget('mongodb://127.0.0.1:27017/spectra_test?replicaSet=rs0', 'test').local,
    ).toBe(true);
  });

  it('never puts the password in an error message', () => {
    let msg = '';
    try {
      checkMongoTarget(`${SRV}/wrong`, 'dev');
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).not.toContain('PASSWORD');
    expect(redactUris(`failed to reach ${SRV}/spectra_dev now`)).toBe(
      'failed to reach <uri redacted> now',
    );
  });

  it('D-075: substitutes only a spectra_test database, keeping credentials and options', () => {
    expect(withDatabase(`${SRV}/spectra-saas?retryWrites=true`, 'spectra_test')).toBe(
      `${SRV}/spectra_test?retryWrites=true`,
    );
    expect(withDatabase(SRV, 'spectra_test')).toBe(`${SRV}/spectra_test`);
    expect(() => withDatabase(SRV, 'spectra-saas')).toThrow(/spectra_test/);
  });
});
