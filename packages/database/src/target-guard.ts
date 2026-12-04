/**
 * Safety rules for connecting the infrastructure checks and integration tests to a cloud
 * MongoDB (6c). They run before any connection is opened, so a mistyped or unsafe URI never
 * reaches a server and test cleanup can never touch another database.
 */
export type CheckTarget = 'dev' | 'test';

export interface MongoTarget {
  /** Host only (no user name or password), safe to print. */
  host: string;
  dbName: string;
  local: boolean;
}

/**
 * Tests use a database whose name starts with `spectra_test`. Dev may use the owner's own
 * database name (D-075), but never a test name and never a system database.
 */
const TEST_DB = /^spectra_test[a-z0-9_]{0,20}$/;
const VALID_DB = /^[A-Za-z0-9_-]{1,38}$/;
const SYSTEM_DBS = new Set(['admin', 'local', 'config']);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
/** Options that switch off certificate or host-name checks are refused (6c security rules). */
const INSECURE_OPTIONS = [
  'tlsallowinvalidcertificates',
  'tlsallowinvalidhostnames',
  'tlsinsecure',
  'tlsdisableocspendpointcheck',
  'tlsdisablecertificaterevocationcheck',
  'sslvalidate',
];

export class UnsafeTargetError extends Error {
  override name = 'UnsafeTargetError';
}

/** Validates a MongoDB URI for a check target. Never includes the URI in error messages. */
export function checkMongoTarget(uri: string, target: CheckTarget): MongoTarget {
  const m = /^(mongodb(?:\+srv)?):\/\/(?:[^@/]*@)?([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/.exec(uri.trim());
  if (!m) throw new UnsafeTargetError('not a mongodb:// or mongodb+srv:// URI');
  const [, scheme, hosts = '', path = '', query = ''] = m;
  const hostList = hosts.split(',').map((h) => h.replace(/:\d+$/, '').toLowerCase());
  const local = hostList.every((h) => LOCAL_HOSTS.has(h));
  const params = new URLSearchParams(query.slice(1));
  const keys = new Map([...params.keys()].map((k) => [k.toLowerCase(), k]));
  for (const bad of INSECURE_OPTIONS) {
    const key = keys.get(bad);
    if (!key) continue;
    const value = (params.get(key) ?? '').toLowerCase();
    // sslValidate=false is the insecure form; the others are insecure when true.
    if (bad === 'sslvalidate' ? value === 'false' : value !== 'false') {
      throw new UnsafeTargetError(`option ${key} disables certificate checks and is refused`);
    }
  }
  if (!local) {
    const tlsKey = keys.get('tls') ?? keys.get('ssl');
    const tlsOff = tlsKey !== undefined && params.get(tlsKey)?.toLowerCase() === 'false';
    if (tlsOff || (scheme === 'mongodb' && tlsKey === undefined)) {
      throw new UnsafeTargetError('a cloud MongoDB must use TLS (mongodb+srv:// or tls=true)');
    }
  }
  const dbName = decodeURIComponent(path.replace(/^\//, ''));
  if (!dbName) {
    throw new UnsafeTargetError(
      `the URI has no database name; add /${target === 'dev' ? 'spectra_dev' : 'spectra_test'} after the host`,
    );
  }
  if (target === 'test' && !TEST_DB.test(dbName)) {
    throw new UnsafeTargetError(
      `the test database name must start with spectra_test (found "${dbName}")`,
    );
  }
  if (target === 'dev') {
    if (!VALID_DB.test(dbName) || SYSTEM_DBS.has(dbName.toLowerCase())) {
      throw new UnsafeTargetError(`"${dbName}" cannot be used as the dev database`);
    }
    if (dbName.toLowerCase().startsWith('spectra_test')) {
      throw new UnsafeTargetError(
        `the dev database must not be a test database (found "${dbName}")`,
      );
    }
  }
  return { host: hostList.join(','), dbName, local };
}

/**
 * Returns the URI with its database name replaced (D-075: tests reuse the owner's connection
 * string but always run in their own database). Keeps credentials, hosts and options unchanged.
 */
export function withDatabase(uri: string, dbName: string): string {
  if (!TEST_DB.test(dbName))
    throw new UnsafeTargetError('only a spectra_test database can be substituted');
  const m = /^(mongodb(?:\+srv)?:\/\/[^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/.exec(uri.trim());
  if (!m) throw new UnsafeTargetError('not a mongodb:// or mongodb+srv:// URI');
  return `${m[1]}/${dbName}${m[3] ?? ''}`;
}

/** Replaces anything URI-like in a message, so a password can never be printed. */
export function redactUris(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<uri redacted>');
}
