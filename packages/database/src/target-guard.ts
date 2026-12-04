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

interface ParsedUri {
  scheme: 'mongodb' | 'mongodb+srv';
  /** `user:password@` exactly as written (percent-encoded), or ''. Never printed. */
  credentials: string;
  hosts: string[];
  dbName: string;
  query: string;
  params: URLSearchParams;
  local: boolean;
}

const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** A value is echoed in an error only if it cannot carry part of a secret. */
const shown = (v: string) => (SAFE_NAME.test(v) ? `"${v}"` : '(not shown)');

/**
 * Parses a MongoDB URI without ever echoing it. 6c-S03: the credentials end at the last `@`
 * before the options; unencoded `@ / ? #` in a user name or password are refused, so part of a
 * password can never be mistaken for a host or database name (and printed).
 */
function parseMongoUri(uri: string): ParsedUri {
  const t = uri.trim();
  const sm = /^(mongodb(?:\+srv)?):\/\//.exec(t);
  if (!sm) throw new UnsafeTargetError('not a mongodb:// or mongodb+srv:// URI');
  const scheme = sm[1] as ParsedUri['scheme'];
  let rest = t.slice(sm[0].length);
  if (rest.includes('#')) throw new UnsafeTargetError('the URI must not contain "#"');
  let credentials = '';
  const q = rest.indexOf('?');
  const beforeQuery = q === -1 ? rest : rest.slice(0, q);
  const at = beforeQuery.lastIndexOf('@');
  if (at !== -1) {
    const creds = beforeQuery.slice(0, at);
    if (!/^[^@/?#:]*(:[^@/?#:]*)?$/.test(creds)) {
      throw new UnsafeTargetError(
        'the user name or password contains characters that must be percent-encoded (@ / ? # :)',
      );
    }
    credentials = `${creds}@`;
    rest = rest.slice(at + 1);
  }
  const m = /^([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(rest);
  if (!m) throw new UnsafeTargetError('the URI has no host');
  const [, hostPart = '', path = '', query = ''] = m;
  const hosts = hostPart.split(',').map((h) => h.toLowerCase());
  if (!hosts.every((h) => /^(\[::1\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(h))) {
    throw new UnsafeTargetError('the URI host list is not valid');
  }
  const bare = hosts.map((h) => h.replace(/:\d+$/, ''));
  let dbName: string;
  try {
    dbName = decodeURIComponent(path.replace(/^\//, ''));
  } catch {
    throw new UnsafeTargetError('the database name is not valid');
  }
  const params = new URLSearchParams(query.slice(1));
  return {
    scheme,
    credentials,
    hosts: bare,
    dbName,
    query,
    params,
    local: bare.every((h) => LOCAL_HOSTS.has(h)),
  };
}

/**
 * Transport rules for every MongoDB connection (6c-S01/S02): no option may switch off
 * certificate or host-name checks, an option may appear only once (the driver uses the first
 * value, so a repeat could hide an insecure setting), and a non-local server must use TLS.
 */
function checkTransport(p: ParsedUri): void {
  const seen = new Set<string>();
  for (const [rawKey, rawValue] of p.params.entries()) {
    const key = rawKey.toLowerCase();
    if (seen.has(key)) {
      throw new UnsafeTargetError(`option ${shown(rawKey)} is given more than once`);
    }
    seen.add(key);
    const value = rawValue.toLowerCase();
    if (INSECURE_OPTIONS.includes(key)) {
      // sslValidate=false is the insecure form; the others are insecure unless false.
      if (key === 'sslvalidate' ? value !== 'true' : value !== 'false') {
        throw new UnsafeTargetError(
          `option ${shown(rawKey)} disables certificate checks and is refused`,
        );
      }
    }
  }
  if (seen.has('tls') && seen.has('ssl')) {
    throw new UnsafeTargetError('use either tls or ssl, not both');
  }
  if (!p.local) {
    const tls = p.params.get([...p.params.keys()].find((k) => /^(tls|ssl)$/i.test(k)) ?? '');
    const off = tls !== null && tls.toLowerCase() !== 'true';
    if (off || (p.scheme === 'mongodb' && tls === null)) {
      throw new UnsafeTargetError('a cloud MongoDB must use TLS (mongodb+srv:// or tls=true)');
    }
  }
}

/**
 * Checks any MongoDB URI before a connection is opened (web, worker, scripts and tests). Never
 * includes the URI in error messages.
 */
export function assertSafeMongoUri(uri: string): void {
  checkTransport(parseMongoUri(uri));
}

/** Validates a MongoDB URI for a check target. Never includes the URI in error messages. */
export function checkMongoTarget(uri: string, target: CheckTarget): MongoTarget {
  const p = parseMongoUri(uri);
  checkTransport(p);
  const dbName = p.dbName;
  if (!dbName) {
    throw new UnsafeTargetError(
      `the URI has no database name; add /${target === 'dev' ? 'spectra_dev' : 'spectra_test'} after the host`,
    );
  }
  if (target === 'test' && !TEST_DB.test(dbName)) {
    throw new UnsafeTargetError(
      `the test database name must start with spectra_test (found ${shown(dbName)})`,
    );
  }
  if (target === 'dev') {
    if (!VALID_DB.test(dbName) || SYSTEM_DBS.has(dbName.toLowerCase())) {
      throw new UnsafeTargetError(`${shown(dbName)} cannot be used as the dev database`);
    }
    if (dbName.toLowerCase().startsWith('spectra_test')) {
      throw new UnsafeTargetError(
        `the dev database must not be a test database (found ${shown(dbName)})`,
      );
    }
  }
  return { host: p.hosts.join(','), dbName, local: p.local };
}

/**
 * Returns the URI with its database name replaced (D-075: tests reuse the owner's connection
 * string but always run in their own database). Keeps credentials, hosts and options unchanged.
 */
export function withDatabase(uri: string, dbName: string): string {
  if (!TEST_DB.test(dbName))
    throw new UnsafeTargetError('only a spectra_test database can be substituted');
  const p = parseMongoUri(uri);
  const hostPart = uri.trim().slice(`${p.scheme}://${p.credentials}`.length).split(/[/?]/)[0];
  return `${p.scheme}://${p.credentials}${hostPart}/${dbName}${p.query}`;
}

/** Replaces anything URI-like in a message, so a password can never be printed. */
export function redactUris(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<uri redacted>');
}
