import next from '../.open-next/worker.js';
import { commit } from './revision.js';

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
    if (['GET', 'HEAD'].includes(request.method)) {
      if (pathname === '/_version') {
        return Response.json({ commit, ready: false, automation: false }, { headers });
      }
      if (pathname.startsWith('/_next/static/') || pathname === '/icon.svg') {
        return env.ASSETS.fetch(request);
      }
      if (pathname === '/' && !env.DATABASE_URL && !env.MONGODB_URI) {
        // No forwarded paths, method overrides, cookies or server action headers.
        return next.fetch(new Request(new URL('/', request.url), { method: request.method }), env, ctx);
      }
    }
    return new Response('Staging service unavailable during migration.', { status: 503, headers });
  }
};
