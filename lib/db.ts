import { X509Certificate } from 'node:crypto';
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';
import { Pool as NeonPool, neon } from '@neondatabase/serverless';
import { assertDatabaseAccessAllowed, getUiPreviewFlagStatus } from './ui-preview-mode.mjs';

const DEFAULT_PRODUCTION_SUPABASE_REF = 'kafsdnzzjawikoavkhvm';
const NEON_ISRG_ROOT_X1_PEM = `-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh
cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4
WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJuZXQg
U2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBYMTCCAiIw
DQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygch77ct984kIxu
POZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+0TM8ukj13Xnfs7j/
EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6UA5/TR5d8mUgjU+g4rk8
Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sWT8KOEUt+zwvo/7V3LvSye
0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyHB5T0Y3HsLuJvW5iB4YlcNHls
du87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UCB5iPNgiV5+I3lg02dZ77DnKxHZu
8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUvKBds0pjBqAlkd25HN7rOrFleaJ1/cta
JxQZBKT5ZPt0m9STJEadao0xAH0ahmbWnOlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBb
I+e0ocS3MFEvzG6uBQE3xDk3SzynTnjh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqio
ymCzLq9gwQbooMDQaHWBfEbwrbwqHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo
//fb4hVC1CLQJ13hef4Y53CIrU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1Ud
DwEB/wQEAwIBBjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiI
yBpY9umbbjANBgkqhkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu
+ILlaS/V9lZLubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+
EgPbk6ZGQ3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsis
RcOj/KKNFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHC
gKQ5ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7U
rTkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwdC
jNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1NbdWhscdCb+ZAJzVcoy
i3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+wjChP4kqKOJ2qxq4Rgq
sahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE44Za4rF2LN9d11TPAmRGun
UHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0j4r7g1SgEEzwxA57demyPxgc
Yxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh5Xos1AnX5iItreGCc=
-----END CERTIFICATE-----`;
const globalForPg = globalThis as typeof globalThis & {
  ethcryptohubPool?: Pool | NeonPool;
  ethcryptohubAuthPool?: Pool | NeonPool;
};

function assertDatabaseAccessEnabled() {
  assertDatabaseAccessAllowed(process.env);
}

function isPlaceholderSecret(value: string | undefined) {
  const trimmed = value?.trim();
  return !trimmed || trimmed === '[SENSITIVE]';
}

function extractDatabaseProjectRef(env: NodeJS.ProcessEnv): string | null {
  const connectionString = env.SUPABASE_DB_URL ?? env.DATABASE_URL;
  if (connectionString) {
    try {
      const url = new URL(connectionString);
      if (/\.neon\.tech$/i.test(url.hostname)) return 'neon';
      const directHost = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(url.hostname);
      if (directHost) return directHost[1].toLowerCase();
      const user = decodeURIComponent(url.username);
      const poolerUser = /^postgres\.([a-z0-9-]+)$/i.exec(user);
      return poolerUser?.[1]?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  }

  const host = env.SUPABASE_DB_HOST?.trim() ?? '';
  const directHost = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(host);
  if (directHost) return directHost[1].toLowerCase();
  const poolerUser = /^postgres\.([a-z0-9-]+)$/i.exec(env.SUPABASE_DB_USER?.trim() ?? '');
  return poolerUser?.[1]?.toLowerCase() ?? null;
}

export function assertDatabaseTargetIsolation(env: NodeJS.ProcessEnv = process.env) {
  const vercelEnv = env.VERCEL_ENV?.trim().toLowerCase();
  const deploymentEnv = env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase();
  const tradingEnv = (env.SMARTEXIT_TRADING_ENVIRONMENT ?? env.TRADING_ENVIRONMENT)?.trim().toUpperCase();
  const isStagingOrDemo =
    vercelEnv === 'preview' ||
    deploymentEnv === 'staging' ||
    tradingEnv === 'DEMO' ||
    tradingEnv === 'TESTNET';

  if (!isStagingOrDemo) return;

  const productionRef = env.SMARTEXIT_PRODUCTION_SUPABASE_PROJECT_REF?.trim().toLowerCase() || DEFAULT_PRODUCTION_SUPABASE_REF;
  const dbRef = extractDatabaseProjectRef(env);
  if (dbRef && dbRef === productionRef) {
    throw new Error('Staging or Demo execution cannot connect to the Production database.');
  }

  const stagingRef = env.SMARTEXIT_STAGING_SUPABASE_PROJECT_REF?.trim().toLowerCase();
  if (stagingRef && dbRef && dbRef !== stagingRef) {
    if (dbRef === 'neon') return;
    throw new Error(`Database project ref (${dbRef}) does not match configured Staging project (${stagingRef}).`);
  }
}

function validateSslMode(mode: string | undefined) {
  const normalizedMode = mode?.trim().toLowerCase();
  if (normalizedMode && normalizedMode !== 'require' && normalizedMode !== 'verify-full') {
    throw new Error('SUPABASE_DB_SSLMODE must be require or verify-full; certificate verification cannot be disabled.');
  }
}

function certificateAuthority(certificate: string | undefined) {
  if (!certificate) return undefined;
  let value = certificate.trim();
  if (!value || value === '[SENSITIVE]') return undefined;

  if (value.includes('\\n')) {
    value = value.replace(/\\n/g, '\n');
  }

  try {
    if (!new X509Certificate(value).ca) throw new Error();
  } catch {
    throw new Error('SUPABASE_DB_CA_CERT must be a valid PEM-encoded CA certificate.');
  }

  return value;
}

export function databaseSslOptions(
  hostname: string,
  mode = process.env.SUPABASE_DB_SSLMODE,
  caCertificate = process.env.SUPABASE_DB_CA_CERT,
) {
  validateSslMode(mode);
  const ca = certificateAuthority(
    caCertificate || (/\.neon\.tech$/i.test(hostname) ? NEON_ISRG_ROOT_X1_PEM : undefined),
  );
  const rejectUnauthorized = process.env.SUPABASE_DB_REJECT_UNAUTHORIZED === 'false' ? false : true;
  return {
    rejectUnauthorized,
    servername: hostname,
    ...(ca ? { ca } : {}),
  };
}

export function normalizeDatabaseConnectionString(
  connectionString: string,
  mode = process.env.SUPABASE_DB_SSLMODE,
) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Database URL must use PostgreSQL.');
  }
  validateSslMode(mode);
  validateSslMode(url.searchParams.get('sslmode') ?? undefined);
  url.searchParams.delete('sslmode');
  return { connectionString: url.toString(), hostname: url.hostname };
}

export function resolveAuthDatabaseConnection(authConnection: string, primaryConnection: string) {
  if (isPlaceholderSecret(authConnection) || isPlaceholderSecret(primaryConnection)) {
    throw new Error('Authentication database connections must be configured.');
  }
  const authUrl = new URL(authConnection);
  const primaryUrl = new URL(primaryConnection);
  const normalizeHost = (hostname: string) => hostname.toLowerCase().replace(/-pooler(?=\.)/, '');
  if (
    decodeURIComponent(authUrl.username) !== 'smartexit_cf_customer_staging' ||
    authUrl.pathname !== '/smartexit_clean_staging' ||
    !/\.neon\.tech$/i.test(authUrl.hostname) ||
    normalizeHost(authUrl.hostname) !== normalizeHost(primaryUrl.hostname) ||
    authUrl.pathname !== primaryUrl.pathname
  ) {
    throw new Error('Authentication database connection does not match the pinned Staging database.');
  }
  return normalizeDatabaseConnectionString(authConnection);
}

export function isDatabaseConfigured() {
  if (getUiPreviewFlagStatus(process.env) !== 'disabled') return false;
  const connectionString = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
  if (connectionString && !isPlaceholderSecret(connectionString) && !connectionString.includes('[SENSITIVE]')) {
    return true;
  }
  return Boolean(
    process.env.SUPABASE_DB_HOST?.trim() &&
      process.env.SUPABASE_DB_USER?.trim() &&
      !isPlaceholderSecret(process.env.SUPABASE_DB_PASSWORD),
  );
}

function resolvePoolMax(): number {
  const parsed = Number(process.env.SMARTEXIT_DB_POOL_MAX ?? 5);
  if (!Number.isFinite(parsed)) return 5;
  return Math.max(2, Math.min(15, Math.trunc(parsed)));
}

function resolveStatementTimeoutMs(): number {
  const parsed = Number(process.env.SMARTEXIT_DB_STATEMENT_TIMEOUT_MS ?? 15_000);
  if (!Number.isFinite(parsed)) return 15_000;
  return Math.max(2_000, Math.min(60_000, Math.trunc(parsed)));
}

function config(): PoolConfig {
  assertDatabaseAccessEnabled();
  assertDatabaseTargetIsolation(process.env);
  const connectionString = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
  const max = resolvePoolMax();
  const statementTimeout = resolveStatementTimeoutMs();
  if (connectionString) {
    if (isPlaceholderSecret(connectionString) || connectionString.includes('[SENSITIVE]')) {
      throw new Error('Database connection string contains a placeholder or missing credential.');
    }
    const normalized = normalizeDatabaseConnectionString(connectionString);
    return {
      connectionString: normalized.connectionString,
      ssl: databaseSslOptions(normalized.hostname),
      max,
      idleTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      connectionTimeoutMillis: 10_000,
      statement_timeout: statementTimeout,
      application_name: 'ethcryptohub-next',
    };
  }

  const host = process.env.SUPABASE_DB_HOST?.trim();
  const user = process.env.SUPABASE_DB_USER?.trim();
  const password = process.env.SUPABASE_DB_PASSWORD;
  if (!host || !user || isPlaceholderSecret(password)) {
    throw new Error('Configure SUPABASE_DB_URL or SUPABASE_DB_HOST/USER/PASSWORD in the deployment environment.');
  }
  return {
    host,
    port: Number(process.env.SUPABASE_DB_PORT ?? 5432),
    database: process.env.SUPABASE_DB_NAME ?? 'postgres',
    user,
    password,
    ssl: databaseSslOptions(host),
    max,
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    connectionTimeoutMillis: 10_000,
    statement_timeout: statementTimeout,
    application_name: 'ethcryptohub-next',
  };
}

export function pool(): Pool {
  assertDatabaseAccessEnabled();
  assertDatabaseTargetIsolation(process.env);
  if (isCloudflareRequestRuntime()) {
    const connectionString = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
    if (!connectionString || !/\.neon\.tech$/i.test(new URL(connectionString).hostname)) {
      throw new Error('Verified Staging Neon connection required.');
    }
    return new NeonPool({
      connectionString,
      max: 1,
    }) as unknown as Pool;
  }
  if (!globalForPg.ethcryptohubPool) {
    const connectionString = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
    let created: Pool | NeonPool;
    if (connectionString) {
      try {
        const url = new URL(connectionString);
        if (/\.neon\.tech$/i.test(url.hostname)) {
          created = new NeonPool({
            connectionString,
            max: resolvePoolMax(),
          });
        } else {
          created = new Pool(config());
        }
      } catch {
        created = new Pool(config());
      }
    } else {
      created = new Pool(config());
    }
    created.on('error', (error: Error) => {
      console.error('Database pool client error:', error.message);
    });
    globalForPg.ethcryptohubPool = created;
  }
  return globalForPg.ethcryptohubPool as Pool;
}

function isCloudflareRequestRuntime() {
  return process.env.SMARTEXIT_DEPLOYMENT_ENV === 'staging' &&
    typeof navigator !== 'undefined' &&
    navigator.userAgent === 'Cloudflare-Workers';
}
export function authPool(): Pool {
  const authConnection = process.env.AUTH_DATABASE_URL;
  if (!authConnection) return pool();

  assertDatabaseAccessEnabled();
  assertDatabaseTargetIsolation(process.env);
  const primaryConnection = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
  if (!primaryConnection) {
    throw new Error('DATABASE_URL must pin the Staging database before authentication access is enabled.');
  }
  const normalized = resolveAuthDatabaseConnection(authConnection, primaryConnection);
  if (isCloudflareRequestRuntime()) {
    return new NeonPool({
      connectionString: authConnection,
      max: 1,
    }) as unknown as Pool;
  }
  if (!globalForPg.ethcryptohubAuthPool) {
    const created = new NeonPool({
      connectionString: normalized.connectionString,
      max: 2,
    });
    created.on('error', (error: Error) => {
      console.error('Authentication database pool client error:', error.message);
    });
    globalForPg.ethcryptohubAuthPool = created;
  }
  return globalForPg.ethcryptohubAuthPool as Pool;
}

export function shouldDiscardDatabaseClient(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : '';
  if (
    code === 'XX000' ||
    code === '53300' ||
    code.startsWith('08') ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03'
  ) {
    return true;
  }
  return /ECHECKOUTTIMEOUT|Query read timeout|Connection terminated|timeout exceeded|Client has encountered a connection error/i.test(message);
}

export async function query<Row extends QueryResultRow>(sql: string, values: readonly unknown[] = []) {
  if (isCloudflareRequestRuntime()) {
    assertDatabaseAccessEnabled();
    assertDatabaseTargetIsolation(process.env);
    const connection = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
    if (!connection || !/\.neon\.tech$/i.test(new URL(connection).hostname)) {
      throw new Error('Verified Staging Neon connection required.');
    }
    const httpSql = neon(connection, { fullResults: true });
    const result = await httpSql.query(sql, [...values]);
    return result as unknown as import("pg").QueryResult<Row>;
  }
  return queryFromPool<Row>(pool(), sql, values);
}

export async function authQuery<Row extends QueryResultRow>(sql: string, values: readonly unknown[] = []) {
  if (isCloudflareRequestRuntime()) {
    assertDatabaseAccessEnabled();
    assertDatabaseTargetIsolation(process.env);
    const authConnection = process.env.AUTH_DATABASE_URL;
    const primaryConnection = process.env.DATABASE_URL;
    if (!authConnection || !primaryConnection) {
      throw new Error('Staging authentication database is not configured.');
    }
    resolveAuthDatabaseConnection(authConnection, primaryConnection);
    const httpSql = neon(authConnection, { fullResults: true });
    const result = await httpSql.query(sql, [...values]);
    return result as unknown as import("pg").QueryResult<Row>;
  }
  return queryFromPool<Row>(authPool(), sql, values);
}

async function queryFromPool<Row extends QueryResultRow>(
  active: Pool,
  sql: string,
  values: readonly unknown[],
) {
  if (typeof active.connect !== 'function') {
    return active.query<Row>(sql, [...values]);
  }
  const client: PoolClient = await active.connect();
  let discard = false;
  try {
    return await client.query<Row>(sql, [...values]);
  } catch (error) {
    discard = shouldDiscardDatabaseClient(error);
    throw error;
  } finally {
    client.release(discard);
    if (
      isCloudflareRequestRuntime() &&
      active !== (globalForPg.ethcryptohubPool as Pool | undefined) &&
      active !== (globalForPg.ethcryptohubAuthPool as Pool | undefined) &&
      typeof active.end === 'function'
    ) {
      await active.end().catch(() => undefined);
    }
  }
}

export async function withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withClientFromPool(pool(), fn);
}

export async function withAuthClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withClientFromPool(authPool(), fn);
}

async function withClientFromPool<T>(
  active: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client: PoolClient = await active.connect();
  let discard = false;
  try {
    return await fn(client);
  } catch (error) {
    discard = shouldDiscardDatabaseClient(error);
    throw error;
  } finally {
    client.release(discard);
    if (
      isCloudflareRequestRuntime() &&
      active !== (globalForPg.ethcryptohubPool as Pool | undefined) &&
      active !== (globalForPg.ethcryptohubAuthPool as Pool | undefined) &&
      typeof active.end === 'function'
    ) {
      await active.end().catch(() => undefined);
    }
  }
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error(
          'Database transaction rollback failed:',
          rollbackError instanceof Error ? rollbackError.message : 'Unknown database rollback error.',
        );
      }
      throw error;
    }
  });
}

export async function withAuthTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withAuthClient(async (client) => {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error(
          'Authentication database transaction rollback failed:',
          rollbackError instanceof Error ? rollbackError.message : 'Unknown database rollback error.',
        );
      }
      throw error;
    }
  });
}

function isRetryableDatabaseError(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = String(error.code);
  return code.startsWith('08') || ['25006', '40001', '40P01', '53300', '57P01', '57P02', '57P03'].includes(code);
}

export async function retryDatabaseWrite<T>(operation: () => Promise<T>, retries = 2): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= retries || !isRetryableDatabaseError(error)) throw error;
      const delayMs = 150 * (2 ** attempt);
      console.error(`Transient database write failure; retrying in ${delayMs}ms (attempt ${attempt + 1}/${retries}).`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function recordSignalPersistenceFailure(
  scannerType: 'STANDARD' | 'HIGH_RISK',
  source: string,
  error: unknown,
) {
  const message = error instanceof Error ? error.message : 'Unknown signal persistence failure.';
  try {
    const run = process.env.AUTH_DATABASE_URL ? authQuery : query;
    await run(
      `INSERT INTO public.signal_persistence_failures (scanner_type, source, error_message)
       VALUES ($1, $2, $3)`,
      [scannerType, source, message.slice(0, 4000)],
    );
  } catch (loggingError) {
    console.error(
      `Signal persistence failure could not be recorded in the database (${scannerType}/${source}):`,
      loggingError instanceof Error ? loggingError.message : 'Unknown logging error.',
    );
  }
}
