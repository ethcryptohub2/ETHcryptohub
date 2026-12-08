import { MongoClient } from 'mongodb';

let cachedClient: MongoClient | null = null;

export function isMongoConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const uri = env.MONGODB_URI?.trim();
  return Boolean(uri && !uri.includes('[SENSITIVE]'));
}

export async function pingMongo(env: NodeJS.ProcessEnv = process.env): Promise<{
  configured: boolean;
  ok: boolean;
  latencyMs: number | null;
}> {
  if (!isMongoConfigured(env)) return { configured: false, ok: false, latencyMs: null };
  const start = Date.now();
  try {
    cachedClient ??= new MongoClient(env.MONGODB_URI!.trim(), {
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
    });
    await cachedClient.connect();
    await cachedClient.db('smartexit_staging').command({ ping: 1 });
    return { configured: true, ok: true, latencyMs: Date.now() - start };
  } catch {
    return { configured: true, ok: false, latencyMs: Date.now() - start };
  }
}
