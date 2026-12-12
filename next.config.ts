import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  env: { SMARTEXIT_WORKERS_BUILD: process.env.SMARTEXIT_WORKERS_BUILD || '0' },
  turbopack: {
    resolveAlias: {
      '../../../../../lib/binance-rate-limit.js': './lib/binance-rate-limit.ts',
      '../../../../../lib/candle-cache.js': './lib/candle-cache.ts',
    },
  },
  experimental: {
    authInterrupts: true,
  },
  serverExternalPackages: ['pg', 'sharp'],
  outputFileTracingIncludes: {
    '/*': ['./supabase/migrations/*.sql', './node_modules/pg-cloudflare/dist/index.js'],
  },
  agentRules: false,
};

export default nextConfig;
