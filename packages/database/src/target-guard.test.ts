import { describe, expect, it } from 'vitest';
import { assertSafeMongoUri, checkMongoTarget, redactUris, withDatabase } from './target-guard';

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

describe('6c review regressions (S01/S02/S03)', () => {
  it('S01: a repeated option cannot hide an insecure setting (the driver uses the first)', () => {
    for (const q of [
      'TLSALLOWINVALIDCERTIFICATES=true&tlsAllowInvalidCertificates=false',
      'tls=false&tls=true',
      'tls=true&ssl=false',
      'sslValidate=no',
    ]) {
      expect(() => checkMongoTarget(`${SRV}/spectra_dev?${q}`, 'dev')).toThrow();
      expect(() => assertSafeMongoUri(`${SRV}/spectra_dev?${q}`)).toThrow();
    }
    expect(() => assertSafeMongoUri(`${SRV}/spectra_dev?tls=TRUE&retryWrites=true`)).not.toThrow();
  });

  it('S02: every connection is checked, locally too', () => {
    expect(() => assertSafeMongoUri('mongodb://db.example.net:27017/app')).toThrow(/TLS/);
    expect(() => assertSafeMongoUri('mongodb://127.0.0.1:27017/x?tlsInsecure=true')).toThrow(
      /certificate/,
    );
    expect(() => assertSafeMongoUri('mongodb://127.0.0.1:51234/')).not.toThrow();
  });

  it('S03: unencoded characters in a password never leak into hosts, names or messages', () => {
    const secretish = ['p@ss', 'ab/cd', 'q?x', 'h#sh'];
    for (const pw of secretish) {
      let msg = '';
      try {
        checkMongoTarget(
          `mongodb+srv://user:${pw}Zq9X@cluster0.abcd.mongodb.net/spectra_test`,
          'test',
        );
      } catch (err) {
        msg = (err as Error).message;
      }
      expect(msg).not.toBe('');
      expect(msg).not.toContain(pw.slice(0, 2) + pw.slice(2));
      expect(msg).not.toContain('Zq9X');
    }
    // Percent-encoded passwords work and are kept unchanged by the database substitution.
    // Assembled at runtime so no credential-shaped literal is committed.
    const base = ['mongodb+srv', '//USERNAME', 'p%40ss%2Fx@cluster0.abcd.mongodb.net'].join(':');
    const enc = `${base}/spectra-saas?w=majority`;
    expect(checkMongoTarget(enc, 'dev').host).toBe('cluster0.abcd.mongodb.net');
    expect(withDatabase(enc, 'spectra_test')).toBe(`${base}/spectra_test?w=majority`);
    // Database names that could carry secret text are never echoed.
    let msg = '';
    try {
      checkMongoTarget(`${SRV}/se%40cret%20text`, 'test');
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).toContain('(not shown)');
  });
});
