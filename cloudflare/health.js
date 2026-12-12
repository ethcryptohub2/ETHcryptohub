import { neon } from '@neondatabase/serverless';
import { MongoClient } from 'mongodb';

const auth = 'https://ghecpkpaxbrvehquhzkr.supabase.co';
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

async function inspect(env) {
  const checks = {};
  async function probe(name, check) {
    try {
      const result = await check();
      checks[name] = typeof result === 'number' ? result : result ? 'ok' : 'configuration';
      return result === true || result === 200;
    } catch (err) {
      checks[name] = classifyHealthError(err);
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
  const [database, mongo, supabaseAuth, aiHub] = await Promise.all([
    probe('database', async () => {
      if (!env.DATABASE_URL) return false;
      const url = new URL(env.DATABASE_URL);
      if (!/^ep-twilight-rain-biwkxoyf(-pooler)?\.c-5\.ap-southeast-1\.aws\.neon\.tech$/.test(url.hostname)
          || url.pathname !== '/smartexit_clean_staging') return false;
      if (url.username !== 'smartexit_cf_stage_reader') return false;
      const sql = neon(env.DATABASE_URL);
      const [row] = await sql`SELECT current_database() AS db, current_user AS role, count(symbol)::int AS eligible FROM public.scanner_coin_configs`;
      if (row.db !== 'smartexit_clean_staging' || row.role !== 'smartexit_cf_stage_reader') return false;
      checks.eligible = row.eligible;
      return row.eligible > 0;
    }),
    probe('mongo', async () => {
      if (!isStagingMongoUri(env.MONGODB_URI, env.SMARTEXIT_STAGING_MONGODB_HOST)) return false;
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
    probe('supabaseAuth', () => env.NEXT_PUBLIC_SUPABASE_URL === auth && env.NEXT_PUBLIC_SUPABASE_ANON_KEY &&
      get(auth + '/auth/v1/health', { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY })),
    probe('aiHub', () => env.AI_GATEWAY_URL?.replace(/\/$/, '') === hub && env.AI_GATEWAY_API_KEY &&
      get(hub + '/api/v1/health', {})),
  ]);
  return { database, mongo, supabaseAuth, aiHub, checks, checkedAt: new Date().toISOString() };
}

// Cache only resolved booleans, never sockets or promises owned by another request.
export async function health(env) {
  if (Date.now() < expires) return last ?? { pending: true };
  expires = Date.now() + 60000;
  last = await inspect(env);
  return last;
}
