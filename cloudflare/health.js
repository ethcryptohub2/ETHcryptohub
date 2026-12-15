import { neon } from '@neondatabase/serverless';
import { MongoClient } from 'mongodb';

const hub = 'https://smartexit-ai-hub.vercel.app';
let last;
let expires = 0;

export function isStagingMongoUri(uri, expectedHost) {
  if (typeof uri !== 'string' || typeof expectedHost !== 'string' || !expectedHost.trim()) return false;
  const parsed = new URL(uri);
  return ['mongodb:', 'mongodb+srv:'].includes(parsed.protocol) &&
    parsed.pathname === '/smartexit_staging' &&
    parsed.hostname.toLowerCase() === expectedHost.trim().toLowerCase();
}

export function isStagingAuthDatabaseUri(uri) {
  if (typeof uri !== 'string' || !uri) return false;
  try {
    const parsed = new URL(uri);
    return ['postgres:', 'postgresql:'].includes(parsed.protocol) &&
      /^ep-twilight-rain-biwkxoyf(-pooler)?\.c-5\.ap-southeast-1\.aws\.neon\.tech$/.test(parsed.hostname) &&
      parsed.pathname === '/smartexit_clean_staging' &&
      decodeURIComponent(parsed.username) === 'smartexit_cf_customer_staging';
  } catch {
    return false;
  }
}

export function classifyHealthError(err) {
  const topologyError = err?.reason?.servers?.values?.().next?.()?.value?.error;
  const related = [err, err?.cause, topologyError, topologyError?.cause].filter(Boolean);
  const diagnostic = related.map(error =>
    [error?.name, error?.code, error?.message].filter(Boolean).join(' '),
  ).join(' ');
  return /not implemented|unsupported|not yet|not available/i.test(diagnostic) ? 'unsupported'
    : /EAI_AGAIN|ENOTFOUND|ESERVFAIL|dns|srv|getaddrinfo|querySrv/i.test(diagnostic) ? 'dns'
    : /ETIMEDOUT|timed? ?out|timeout/i.test(diagnostic) ? 'timeout'
    : /authenticat|permission denied/i.test(diagnostic) ? 'authentication'
    : /context|request scope/i.test(diagnostic) ? 'request context'
    : /ssl|tls|certificate/i.test(diagnostic) ? 'tls'
    : /ECONNRESET|EPIPE|closed|socket hang up/i.test(diagnostic) ? 'socket closed'
    : /ECONNREFUSED/i.test(diagnostic) ? 'refused'
    : /EHOSTUNREACH|ENETUNREACH|MongoNetworkError/i.test(diagnostic) ? 'network'
    : /server selection|IP whitelist|access list|MongoServerSelectionError/i.test(diagnostic) ? 'server selection'
    : /MongoParseError|invalid.*(url|scheme)|parse/i.test(diagnostic) ? 'uri'
    : /not a function|not a constructor/i.test(diagnostic) ? 'runtime API'
    : 'connection';
}

const TRANSIENT_HEALTH_CATEGORIES = new Set([
  'timeout',
  'connection',
  'socket closed',
  'network',
  'dns',
  'refused',
]);

export function isTransientHealthCategory(category) {
  return TRANSIENT_HEALTH_CATEGORIES.has(category);
}

export function databaseRouteKind(uri) {
  try {
    const host = new URL(uri).hostname;
    if (host.includes('-pooler.')) return 'pooler';
    if (host.startsWith('ep-')) return 'direct';
  } catch {
    return 'unknown';
  }
  return 'unknown';
}

export function healthResultTtlMs(result) {
  if (result?.ready) return 60_000;
  if (result?.checks?.healthDeadline === 'timeout') return 5_000;
  const categories = [
    result?.checks?.database,
    result?.checks?.authDatabase,
    result?.checks?.customerDatabase,
    result?.checks?.routeDatabase,
  ];
  return categories.some((category) => isTransientHealthCategory(category)) ? 5_000 : 30_000;
}

export function healthDeadlineResult(checkedAt = new Date().toISOString()) {
  return {
    ready: false,
    database: false,
    authDatabase: false,
    customerDatabase: false,
    scannerDatabase: false,
    adminDatabase: false,
    squareDatabase: false,
    mongo: false,
    supabaseAuth: 'not-used',
    aiHub: false,
    checks: { healthDeadline: 'timeout', database: 'timeout' },
    checkedAt,
    dependencyStatus: 'degraded',
  };
}

export function dependencyStatusFor(result) {
  if (result?.ready) return 'ok';
  if (result?.checks?.healthDeadline === 'timeout') return 'degraded';
  const categories = [
    result?.checks?.database,
    result?.checks?.authDatabase,
    result?.checks?.customerDatabase,
    result?.checks?.routeDatabase,
  ];
  return categories.some((category) => isTransientHealthCategory(category)) ? 'degraded' : 'unavailable';
}

export async function runTransientProbe(check, options = {}) {
  const attempts = options.attempts ?? 2;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await withProbeTimeout(check(), timeoutMs);
    } catch (error) {
      lastError = error;
      if (!isTransientHealthCategory(classifyHealthError(error)) || attempt === attempts - 1) throw error;
      await sleep(200 * (2 ** attempt));
    }
  }
  throw lastError;
}

function withProbeTimeout(work, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Database health probe timed out.');
      error.name = 'TimeoutError';
      error.code = 'ETIMEDOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => clearTimeout(timer));
}

export function healthProbeDiagnostic(name, err) {
  const topologyError = err?.reason?.servers?.values?.().next?.()?.value?.error;
  const related = [
    ['error', err],
    ['cause', err?.cause],
    ['topologyError', topologyError],
    ['topologyCause', topologyError?.cause],
  ];
  const details = { probe: name, category: classifyHealthError(err) };
  for (const [prefix, error] of related) {
    if (typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)) {
      details[`${prefix}Name`] = error.name;
    }
    if (typeof error?.code === 'string' && /^[A-Z0-9_]{1,48}$/i.test(error.code)) {
      details[`${prefix}Code`] = error.code;
    }
  }
  return details;
}

async function inspect(env) {
  const checks = {};
  const routeDatabaseAccess = { scanner: false, admin: false, square: false };
  async function probe(name, check, options = {}) {
    try {
      const result = options.retryTransient
        ? await runTransientProbe(check, options)
        : await check();
      checks[name] = typeof result === 'number' || typeof result === 'string'
        ? result
        : result ? 'ok' : 'configuration';
      return result === true || result === 200;
    } catch (err) {
      const diagnostic = healthProbeDiagnostic(name, err);
      checks[name] = diagnostic.category;
      if (name === 'mongo' || /database/i.test(name)) console.warn('[health] probe failed', diagnostic);
      return false;
    }
  }
  const get = async (url, headers) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });
      await response.text();
      return response.status;
    } finally { clearTimeout(timer); }
  };
  const [database, authDatabase, customerDatabase, routeDatabase, mongo, aiHub] = await Promise.all([
    probe('database', async () => {
      if (!env.DATABASE_URL) return false;
      const url = new URL(env.DATABASE_URL);
      if (!/^ep-twilight-rain-biwkxoyf(-pooler)?\.c-5\.ap-southeast-1\.aws\.neon\.tech$/.test(url.hostname)
          || url.pathname !== '/smartexit_clean_staging') return false;
      if (url.username !== 'smartexit_cf_stage_reader') return false;
      checks.readerDatabaseRoute = databaseRouteKind(env.DATABASE_URL);
      const sql = neon(env.DATABASE_URL);
      const [row] = await sql`SELECT current_database() AS db, current_user AS role,
        count(symbol)::int AS reader_visible,
        count(symbol) FILTER (WHERE is_enabled)::int AS reader_enabled,
        count(symbol) FILTER (WHERE is_admin_disabled)::int AS reader_admin_disabled
        FROM public.scanner_coin_configs`;
      if (row.db !== 'smartexit_clean_staging' || row.role !== 'smartexit_cf_stage_reader') return false;
      checks.readerVisibleSymbols = row.reader_visible;
      checks.readerEnabledSymbols = row.reader_enabled;
      checks.readerAdminDisabledSymbols = row.reader_admin_disabled;
      try {
        const [sync] = await sql`SELECT exchange_status, discovered_count, inactive_count FROM public.scanner_sync_state WHERE singleton = TRUE`;
        checks.universeSyncStatus = sync?.exchange_status ?? 'missing';
        checks.lastDiscoveredSymbols = sync?.discovered_count ?? null;
        checks.lastInactiveSymbols = sync?.inactive_count ?? null;
      } catch {
        checks.universeSyncStatus = 'not-visible';
      }
      try {
        const [scan] = await sql`SELECT value_json->>'totalEligible' AS scan_universe FROM public.app_settings WHERE key = 'scanner_v2_state'`;
        checks.scanUniverse = scan?.scan_universe ?? null;
      } catch {
        checks.scanUniverse = null;
      }
      return row.reader_visible > 0;
    }, { retryTransient: true, attempts: 2, timeoutMs: 8000 }),
    probe('authDatabase', async () => {
      if (!isStagingAuthDatabaseUri(env.AUTH_DATABASE_URL)) return false;
      checks.authDatabaseRoute = databaseRouteKind(env.AUTH_DATABASE_URL);
      const sql = neon(env.AUTH_DATABASE_URL);
      const [row] = await sql`
        SELECT current_database() AS db, current_user AS role,
          has_column_privilege(current_user, 'public.users', 'id', 'SELECT') AS read_user_id,
          has_column_privilege(current_user, 'public.users', 'email', 'SELECT') AS read_user_email,
          has_column_privilege(current_user, 'public.users', 'password_hash', 'SELECT') AS read_password_hash,
          has_column_privilege(current_user, 'public.users', 'last_login', 'UPDATE') AS update_last_login,
          has_column_privilege(current_user, 'public.auth_sessions', 'user_id', 'INSERT') AS insert_session,
          has_column_privilege(current_user, 'public.auth_sessions', 'token_hash', 'SELECT') AS read_session_token,
          has_table_privilege(current_user, 'public.auth_sessions', 'DELETE') AS delete_session,
          has_sequence_privilege(current_user, 'public.auth_sessions_id_seq', 'USAGE') AS session_sequence,
          has_column_privilege(current_user, 'public.auth_rate_limits', 'rate_key', 'INSERT') AS insert_rate_limit,
          has_column_privilege(current_user, 'public.auth_rate_limits', 'request_count', 'UPDATE') AS update_rate_limit
      `;
      const ready = row?.db === 'smartexit_clean_staging' &&
        row?.role === 'smartexit_cf_customer_staging' &&
        row?.read_user_id && row?.read_user_email && row?.read_password_hash &&
        row?.update_last_login && row?.insert_session && row?.read_session_token &&
        row?.delete_session && row?.session_sequence && row?.insert_rate_limit &&
        row?.update_rate_limit;
      return ready ? true : 'permissions';
    }, { retryTransient: true, attempts: 2, timeoutMs: 8000 }),
    probe('customerDatabase', async () => {
      if (!isStagingAuthDatabaseUri(env.AUTH_DATABASE_URL)) return false;
      const sql = neon(env.AUTH_DATABASE_URL);
      const [row] = await sql`
        SELECT current_database() AS db, current_user AS role,
          COALESCE((
            SELECT bool_and(has_column_privilege(current_user, relation_name, column_name, 'SELECT'))
              FROM (VALUES
                ('public.subscriptions','id'),('public.subscriptions','user_id'),
                ('public.subscriptions','subscription_status'),('public.subscriptions','trial_started_at'),
                ('public.subscriptions','trial_expires_at'),('public.subscriptions','premium_started_at'),
                ('public.subscriptions','premium_expires_at'),('public.subscriptions','activated_by_code_id'),
                ('public.subscriptions','plan_id'),
                ('public.subscription_plans','id'),('public.subscription_plans','plan_name'),
                ('public.subscription_plans','plan_key'),
                ('public.market_signals','id'),('public.market_signals','signal_key'),
                ('public.market_signals','scanner_type'),('public.market_signals','symbol'),
                ('public.market_signals','timeframe'),('public.market_signals','side'),
                ('public.market_signals','strategy_name'),('public.market_signals','setup_score'),
                ('public.market_signals','entry_price'),('public.market_signals','entry_zone_low'),
                ('public.market_signals','entry_zone_high'),('public.market_signals','initial_stop'),
                ('public.market_signals','tp1'),('public.market_signals','tp2'),('public.market_signals','tp3'),
                ('public.market_signals','latest_price'),('public.market_signals','generated_at'),
                ('public.market_signals','expires_at'),('public.market_signals','status'),
                ('public.market_signals','archived_cycle_id'),('public.market_signals','cycle_id'),
                ('public.market_signals','realized_pnl'),('public.market_signals','simulated_pnl'),
                ('public.market_signals','closed_at'),
                ('public.signal_quality_decisions','id'),('public.signal_quality_decisions','signal_id'),
                ('public.signal_quality_decisions','signal_key'),('public.signal_quality_decisions','scanner_type'),
                ('public.signal_quality_decisions','symbol'),('public.signal_quality_decisions','timeframe'),
                ('public.signal_quality_decisions','side'),('public.signal_quality_decisions','quality_score'),
                ('public.signal_quality_decisions','risk_reward'),('public.signal_quality_decisions','deterministic_approved'),
                ('public.signal_quality_decisions','ai_advisory'),('public.signal_quality_decisions','decision_status'),
                ('public.signal_quality_decisions','reasons'),('public.signal_quality_decisions','created_at'),
                ('public.signal_quality_decisions','archived_cycle_id'),
                ('public.trading_cycles','id'),('public.trading_cycles','cycle_key'),
                ('public.trading_cycles','label'),('public.trading_cycles','status'),
                ('public.trading_cycles','environment'),('public.trading_cycles','cycle_number'),
                ('public.signal_events','id'),('public.signal_events','signal_id'),
                ('public.signal_events','event_type'),('public.signal_events','event_timestamp'),
                ('public.trade_executions','id'),('public.trade_executions','signal_id'),
                ('public.trade_executions','user_id'),('public.trade_executions','exchange'),
                ('public.trade_executions','strategy'),('public.trade_executions','environment'),
                ('public.trade_executions','closed_at'),('public.trade_executions','symbol'),
                ('public.trade_executions','side'),('public.trade_executions','execution_status'),
                ('public.trade_executions','protection_status'),('public.trade_executions','entry_price'),
                ('public.trade_executions','actual_fill_price'),('public.trade_executions','quantity'),
                ('public.trade_executions','leverage'),('public.trade_executions','stop_loss'),
                ('public.trade_executions','take_profit'),('public.trade_executions','tp1_price'),
                ('public.trade_executions','tp2_price'),('public.trade_executions','tp3_price'),
                ('public.trade_executions','tp1_reached_at'),('public.trade_executions','tp2_reached_at'),
                ('public.trade_executions','tp3_reached_at'),('public.trade_executions','sl_order_id'),
                ('public.trade_executions','tp_order_id'),('public.trade_executions','trailing_order_id'),
                ('public.trade_executions','binance_order_id'),('public.trade_executions','realized_pnl'),
                ('public.trade_executions','net_realized_pnl'),('public.trade_executions','created_at'),
                ('public.users','id'),('public.users','email')
              ) AS required(relation_name, column_name)
          ), false) AS customer_columns,
          has_function_privilege(current_user, 'public.signal_quality_allows(bigint)', 'EXECUTE') AS quality_function,
          has_function_privilege(current_user, 'public.normalize_signal_symbol(text)', 'EXECUTE') AS normalize_signal_symbol
      `;
      checks.signalPersistencePrivilege = row?.normalize_signal_symbol === true ? 'ok' : 'permissions';
      const ready = row?.db === 'smartexit_clean_staging' &&
        row?.role === 'smartexit_cf_customer_staging' &&
        row?.customer_columns && row?.quality_function;
      return ready ? true : 'permissions';
    }, { retryTransient: true, attempts: 2, timeoutMs: 8000 }),
    probe('routeDatabase', async () => {
      if (!env.DATABASE_URL) return false;
      const url = new URL(env.DATABASE_URL);
      if (!/^ep-twilight-rain-biwkxoyf(-pooler)?\.c-5\.ap-southeast-1\.aws\.neon\.tech$/.test(url.hostname)
          || url.pathname !== '/smartexit_clean_staging'
          || decodeURIComponent(url.username) !== 'smartexit_cf_stage_reader') return false;
      const sql = neon(env.DATABASE_URL);
      const [row] = await sql`
        SELECT current_database() AS db, current_user AS role,
          (
            SELECT bool_and(has_column_privilege(current_user, relation_name, column_name, 'SELECT'))
              FROM (VALUES
                ('public.market_signals','id'),
                ('public.signal_quality_decisions','signal_id'),
                ('public.signal_quality_decisions','decision_status')
              ) AS required(relation_name, column_name)
          ) AS scanner_access,
          (
            SELECT bool_and(has_column_privilege(current_user, relation_name, column_name, 'SELECT'))
              FROM (VALUES
                ('public.users','id'),('public.users','email'),
                ('public.subscriptions','user_id'),('public.subscriptions','subscription_status')
              ) AS required(relation_name, column_name)
          ) AS admin_access,
          (
            SELECT bool_and(has_column_privilege(current_user, relation_name, column_name, 'SELECT'))
              FROM (VALUES
                ('public.square_post_queue','id'),
                ('public.square_signal_events','id'),
                ('public.square_settings','id'),
                ('public.square_post_history','post_id'),
                ('public.square_media_assets','id'),
                ('public.market_signals','id')
              ) AS required(relation_name, column_name)
          ) AS square_access
      `;
      if (row?.db !== 'smartexit_clean_staging' || row?.role !== 'smartexit_cf_stage_reader') {
        return 'identity';
      }
      routeDatabaseAccess.scanner = row.scanner_access === true;
      routeDatabaseAccess.admin = row.admin_access === true;
      routeDatabaseAccess.square = row.square_access === true;
      checks.scannerDatabase = routeDatabaseAccess.scanner ? 'ok' : 'permissions';
      checks.adminDatabase = routeDatabaseAccess.admin ? 'ok' : 'permissions';
      checks.squareDatabase = routeDatabaseAccess.square ? 'ok' : 'permissions';
      return true;
    }, { retryTransient: true, attempts: 2, timeoutMs: 8000 }),
    probe('mongo', async () => {
      if (!isStagingMongoUri(env.MONGODB_URI, env.SMARTEXIT_STAGING_MONGODB_HOST)) return false;
      if (env.SMARTEXIT_DEPLOYMENT_ENV === 'staging' && env.SMARTEXIT_STAGING_ENABLE_MONGO_PROBE !== 'true') {
        return false;
      }
      const client = new MongoClient(env.MONGODB_URI, {
        serverMonitoringMode: 'poll', serverSelectionTimeoutMS: 5000, connectTimeoutMS: 4000,
        socketTimeoutMS: 4000, waitQueueTimeoutMS: 4000, maxPoolSize: 1, retryReads: false,
      });
      try {
        await client.connect();
        return (await client.db('smartexit_staging').command({ ping: 1 }, { maxTimeMS: 3000 })).ok === 1;
      }
      finally { await client.close(); }
    }),
    probe('aiHub', () => env.AI_GATEWAY_URL?.replace(/\/$/, '') === hub && env.AI_GATEWAY_API_KEY &&
      get(hub + '/api/v1/health', {})),
  ]);
  for (const feature of ['scannerDatabase', 'adminDatabase', 'squareDatabase']) {
    if (!checks[feature]) checks[feature] = checks.routeDatabase || 'configuration';
  }
  const ready = database === true && authDatabase === true &&
    customerDatabase === true && routeDatabase === true && routeDatabaseAccess.scanner;
  checks.supabaseAuth = 'not-used';
  const result = {
    ready,
    database,
    authDatabase,
    customerDatabase,
    scannerDatabase: routeDatabaseAccess.scanner,
    adminDatabase: routeDatabaseAccess.admin,
    squareDatabase: routeDatabaseAccess.square,
    mongo,
    supabaseAuth: 'not-used',
    aiHub,
    checks,
    checkedAt: new Date().toISOString(),
  };
  result.dependencyStatus = dependencyStatusFor(result);
  return result;
}

let inflight = null;

// Cache only resolved booleans, never sockets or promises owned by another request.
export async function health(env) {
  if (Date.now() < expires && last) return last;
  const isWorkersRuntime = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
  if (isWorkersRuntime) {
    let result;
    try {
      result = await withProbeTimeout(inspect(env), 20_000);
    } catch (error) {
      if (classifyHealthError(error) !== 'timeout') throw error;
      result = healthDeadlineResult();
    }
    last = result;
    expires = Date.now() + healthResultTtlMs(result);
    return result;
  }
  if (!inflight) {
    inflight = inspect(env)
      .then((result) => {
        last = result;
        expires = Date.now() + healthResultTtlMs(result);
        return result;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}
