import { neon } from '@neondatabase/serverless';
import { MongoClient } from 'mongodb';

const auth = 'https://ghecpkpaxbrvehquhzkr.supabase.co';
const hub = 'https://smartexit-ai-hub.vercel.app';
let last;
let expires = 0;

async function probe(check) {
  try { return Boolean(await check()); } catch { return false; }
}

async function inspect(env) {
  const get = async (url, headers) => {
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(4000) });
    await response.body?.cancel();
    return response.status === 200;
  };
  const [database, mongo, supabaseAuth, aiHub] = await Promise.all([
    probe(async () => {
      if (!env.DATABASE_URL) return false;
      const url = new URL(env.DATABASE_URL);
      if (!/^ep-twilight-rain-biwkxoyf(-pooler)?\.c-5\.ap-southeast-1\.aws\.neon\.tech$/.test(url.hostname)
          || url.pathname !== '/smartexit_clean_staging') return false;
      const sql = neon(env.DATABASE_URL, { fetchOptions: { signal: AbortSignal.timeout(4000) } });
      const [row] = await sql`SELECT current_database() AS db`;
      return row.db === 'smartexit_clean_staging';
    }),
    probe(async () => {
      if (!env.MONGODB_URI || new URL(env.MONGODB_URI).pathname !== '/smartexit_staging') return false;
      const client = new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 3500, connectTimeoutMS: 2500, maxPoolSize: 1, retryReads: false,
      });
      try { return (await client.db('smartexit_staging').command({ ping: 1 })).ok === 1; }
      finally { await client.close(); }
    }),
    probe(() => env.NEXT_PUBLIC_SUPABASE_URL === auth && env.NEXT_PUBLIC_SUPABASE_ANON_KEY &&
      get(auth + '/auth/v1/health', { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY })),
    probe(() => env.AI_GATEWAY_URL?.replace(/\/$/, '') === hub && env.AI_GATEWAY_API_KEY &&
      get(hub + '/api/v1/health', {})),
  ]);
  return { database, mongo, supabaseAuth, aiHub, checkedAt: new Date().toISOString() };
}

// Cache only resolved booleans, never sockets or promises owned by another request.
export async function health(env) {
  if (Date.now() < expires) return last ?? { pending: true };
  expires = Date.now() + 60000;
  last = await inspect(env);
  return last;
}
