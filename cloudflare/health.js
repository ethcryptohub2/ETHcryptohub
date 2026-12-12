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
      const message = String(err?.message);
      checks[name] = /not implemented|unsupported|not yet|not available/i.test(message) ? 'unsupported'
        : /dns|srv|getaddrinfo/i.test(message) ? 'dns'
        : /timed? ?out|timeout/i.test(message) ? 'timeout'
        : /authenticat|permission denied/i.test(message) ? 'authentication'
        : /context|request scope/i.test(message) ? 'request context'
        : /ssl|tls|certificate/i.test(message) ? 'tls'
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
      const sql = neon(env.DATABASE_URL, { fetchOptions: { signal: AbortSignal.timeout(4000) } });
      const [row] = await sql`SELECT current_database() AS db, current_user AS role`;
      return row.db === 'smartexit_clean_staging' && row.role === 'smartexit_cf_stage_reader';
    }),
    probe('mongo', async () => {
      if (!env.MONGODB_URI || new URL(env.MONGODB_URI).pathname !== '/smartexit_staging') return false;
      const client = new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 3500, connectTimeoutMS: 2500, maxPoolSize: 1, retryReads: false,
      });
      try { return (await client.db('smartexit_staging').command({ ping: 1 })).ok === 1; }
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
