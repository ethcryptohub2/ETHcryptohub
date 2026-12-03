import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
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
    '/*': ['./supabase/migrations/*.sql'],
  },
  agentRules: false,
};

export default nextConfig;
