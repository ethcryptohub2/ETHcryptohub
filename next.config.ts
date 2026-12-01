import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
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
