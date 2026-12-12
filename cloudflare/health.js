import { neon } from '@neondatabase/serverless';
import { MongoClient } from 'mongodb';

const auth = 'https://ghecpkpaxbrvehquhzkr.supabase.co';
const hub = 'https://smartexit-ai-hub.vercel.app';
let last;
let expires = 0;

async function inspect(env) {
  const checks = {};
  async function probe(name, check) {
    try {
      const result = await check();
      checks[name] = typeof result === 'number' ? result : result ? 'ok' : 'configuration';
      return result === true || result === 200;
    } catch (err) {
      const cause = err?.cause ?? err?.reason?.servers?.values?.().next().value?.error;
      const message = [err?.message, cause?.message, cause?.cause?.message].join(' ');
      checks[name] = /not implemented|unsupported|not yet|not available/i.test(message) ? 'unsupported'
        : /dns|srv|getaddrinfo/i.test(message) ? 'dns'
        : /timed? ?out|timeout/i.test(message) ? 'timeout'
        : /authenticat|permission denied/i.test(message) ? 'authentication'
        : /context|request scope/i.test(message) ? 'request context'
        : /ssl|tls|certificate/i.test(message) ? 'tls'
        : /ECONNRESET|closed|socket hang up/i.test(message) ? 'socket closed'
        : /ECONNREFUSED/i.test(message) ? 'refused'
        : /server selection|IP whitelist|access list/i.test(message) ? 'server selection'
        : /invalid.*(url|scheme)|parse/i.test(message) ? 'uri'
        : /not a function/i.test(message) ? 'runtime API'
        : 'connection';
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
      if (!env.MONGODB_URI || new URL(env.MONGODB_URI).pathname !== '/smartexit_staging') return false;
      const client = new MongoClient(env.MONGODB_URI, {
        serverMonitoringMode: 'poll', serverSelectionTimeoutMS: 5000, connectTimeoutMS: 4000, maxPoolSize: 1, retryReads: false,
      });
      try {
        await client.connect();
        return (await client.db('smartexit_staging').command({ ping: 1 })).ok === 1;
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
