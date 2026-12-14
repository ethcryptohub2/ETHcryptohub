import assert from 'node:assert/strict';
import test from 'node:test';
import { GET } from './route.ts';

test('environment route returns LOCAL when unconfigured', async () => {
  const originalEnv = { ...process.env };
  try {
    delete process.env.VERCEL_ENV;
    delete process.env.SMARTEXIT_DEPLOYMENT_ENV;
    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'LOCAL');
    assert.equal(body.label, 'Development · Local');
  } finally {
    process.env = originalEnv;
  }
});

test('environment route fails closed when public and db project refs mismatch', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://ghecpkpaxbrvehquhzkr.supabase.co';
    process.env.SUPABASE_DB_HOST = 'aws-0-ap-south-1.pooler.supabase.com';
    process.env.SUPABASE_DB_USER = 'postgres.kafsdnzzjawikoavkhvm';
    const res = await GET();
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 'FAILED_CLOSED');
    assert.match(body.error, /does not match/);
  } finally {
    process.env = originalEnv;
  }
});

test('environment route confirms STAGING when preview and matching staging ref', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.VERCEL_ENV = 'preview';
    delete process.env.RENDER;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://ghecpkpaxbrvehquhzkr.supabase.co';
    process.env.SUPABASE_DB_USER = 'postgres.ghecpkpaxbrvehquhzkr';
    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'STAGING');
    assert.equal(body.label, 'Staging · Preview');
    assert.equal(body.region, 'provider-managed');
    assert.equal(body.authProvider, 'supabase');
    assert.equal(body.authProjectRef, 'ghecpkpaxbrvehquhzkr');
  } finally {
    process.env = originalEnv;
  }
});

test('environment route identifies Neon custom auth and does not expose a legacy Supabase auth project', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.VERCEL_ENV = 'preview';
    delete process.env.RENDER;
    process.env.DATABASE_URL = 'postgresql://smartexit_cf_stage_reader@ep-twilight-rain-biwkxoyf-pooler.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://ghecpkpaxbrvehquhzkr.supabase.co';
    delete process.env.SUPABASE_DB_URL;
    delete process.env.SUPABASE_DB_USER;
    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.relationalDatabase, 'neon');
    assert.equal(body.authProvider, 'neon-custom-auth');
    assert.equal(body.authProjectRef, null);
  } finally {
    process.env = originalEnv;
  }
});

test('environment route identifies the Cloudflare Staging runtime accurately', async () => {
  const originalEnv = { ...process.env };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
    process.env.DATABASE_URL = 'postgresql://smartexit_cf_stage_reader:fixture@ep-twilight-rain-biwkxoyf-pooler.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    delete process.env.VERCEL_ENV;
    delete process.env.RENDER;
    delete process.env.SUPABASE_DB_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Cloudflare-Workers' },
    });

    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'STAGING');
    assert.equal(body.label, 'Staging · Cloudflare');
    assert.equal(body.hosting, 'Cloudflare Workers');
    assert.equal(body.relationalDatabase, 'neon');
    assert.equal(body.authProvider, 'neon-custom-auth');
    assert.equal(body.liveTradingEnabled, false);
  } finally {
    process.env = originalEnv;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});

test('environment route blocks preview targeting production ref', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.VERCEL_ENV = 'preview';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://kafsdnzzjawikoavkhvm.supabase.co';
    process.env.SUPABASE_DB_USER = 'postgres.kafsdnzzjawikoavkhvm';
    const res = await GET();
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 'FAILED_CLOSED');
    assert.match(body.error, /dangerously targeting Production/);
  } finally {
    process.env = originalEnv;
  }
});

test('environment route fails closed for Render staging without a verified Neon identity', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
    process.env.RENDER_GIT_BRANCH = 'functional-staging';
    process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
    process.env.DATABASE_URL = 'postgresql://user:password@ep-staging.aws-ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    delete process.env.SUPABASE_DB_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.VERCEL_ENV;
    delete process.env.SMARTEXIT_RENDER_PROJECT_ENVIRONMENT;
    delete process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID;
    delete process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY;

    const res = await GET();
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 'FAILED_CLOSED');
    assert.match(body.error, /identity.*missing|does not match/i);
  } finally {
    process.env = originalEnv;
  }
});

test('environment route accepts Render staging only when service, environment, branch, and Neon identity match', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
    process.env.RENDER_GIT_BRANCH = 'functional-staging';
    process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
    process.env.SMARTEXIT_RENDER_PROJECT_ENVIRONMENT = 'staging';
    process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID = 'br-staging-verified';
    process.env.DATABASE_URL = 'postgresql://user:password@ep-staging.aws-ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY =
      'ep-staging.aws-ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    delete process.env.SUPABASE_DB_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.VERCEL_ENV;

    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'STAGING');
    assert.equal(body.label, 'Staging · Singapore');
    assert.equal(body.region, 'ap-southeast-1');
    assert.equal(body.projectRef, 'neon');
    assert.equal(body.hosting, 'Render');
  } finally {
    process.env = originalEnv;
  }
});

test('environment route rejects a staging database on the known Production Neon branch', async () => {
  const originalEnv = { ...process.env };
  try {
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
    process.env.RENDER_GIT_BRANCH = 'functional-staging';
    process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
    process.env.SMARTEXIT_RENDER_PROJECT_ENVIRONMENT = 'staging';
    process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID = 'br-red-block-bizcjxvp';
    process.env.DATABASE_URL = 'postgresql://user:password@ep-production.aws-ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY =
      'ep-production.aws-ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    delete process.env.SUPABASE_DB_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.VERCEL_ENV;

    const res = await GET();
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 'FAILED_CLOSED');
    assert.match(body.error, /identity.*missing|does not match/i);
  } finally {
    process.env = originalEnv;
  }
});
