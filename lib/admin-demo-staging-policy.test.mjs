import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');

const directory = path.dirname(fileURLToPath(import.meta.url));
const sourcePath = path.join(directory, 'admin-demo-staging-policy.ts');
const compiled = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const sourceModule = new Module(sourcePath);
sourceModule.filename = sourcePath;
sourceModule.paths = Module._nodeModulePaths(directory);
sourceModule._compile(compiled.outputText, sourcePath);
const {
  isApprovedAdminDemoStagingTarget,
  isApprovedAdminDemoDeployment,
  getAdminDemoDeploymentBlockers,
  isAdminDemoExecutionRequestApproved,
} = sourceModule.exports;

const httpFile = path.join(directory, 'http.ts');
const httpModule = new Module(httpFile);
httpModule.filename = httpFile;
httpModule.paths = Module._nodeModulePaths(directory);
httpModule._compile(ts.transpileModule(fs.readFileSync(httpFile, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, httpFile);
const { resolveRequestHostname } = httpModule.exports;

const staging = {
  VERCEL_ENV: 'preview',
  VERCEL_GIT_COMMIT_REF: 'functional-staging',
  VERCEL_URL: 'staging.example',
  SMARTEXIT_STAGING_SUPABASE_PROJECT_REF: 'stage-ref',
  SMARTEXIT_PRODUCTION_SUPABASE_PROJECT_REF: 'prod-ref',
  NEXT_PUBLIC_SUPABASE_URL: 'https://stage-ref.supabase.co',
  SUPABASE_DB_URL: 'postgresql://postgres.stage-ref:password@pooler.example:6543/postgres',
};

test('allows only a preview whose public and server DB targets match approved staging', () => {
  assert.equal(isApprovedAdminDemoStagingTarget(staging), true);
});

test('accepts only the exact Render Staging service, functional-staging branch, and host', () => {
  const render = {
    ...staging,
    RENDER: 'true',
    RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
    RENDER_SERVICE_TYPE: 'web',
    RENDER_GIT_BRANCH: 'functional-staging',
    RENDER_EXTERNAL_HOSTNAME: 'smartexit-staging.onrender.com',
    SMARTEXIT_DEPLOYMENT_ENV: 'staging',
  };
  assert.equal(isApprovedAdminDemoDeployment(render, 'smartexit-staging.onrender.com'), true);
  assert.equal(isApprovedAdminDemoDeployment(render, 'other-service.onrender.com'), false);
  assert.equal(isApprovedAdminDemoDeployment({ ...render, RENDER_SERVICE_ID: 'srv-production' },
    'smartexit-staging.onrender.com'), false);
  assert.equal(isApprovedAdminDemoDeployment({ ...render, RENDER_GIT_BRANCH: 'main' },
    'smartexit-staging.onrender.com'), false);
  assert.equal(isApprovedAdminDemoDeployment({ ...render, SMARTEXIT_DEPLOYMENT_ENV: 'production' },
    'smartexit-staging.onrender.com'), false);
  assert.equal(isApprovedAdminDemoDeployment({
    ...render,
    NEXT_PUBLIC_SUPABASE_URL: 'https://prod-ref.supabase.co',
  }, 'smartexit-staging.onrender.com'), false);
});

test('resolves the public Host authority and satisfies the exact Render Staging identity gate', () => {
  const render = {
    ...staging,
    RENDER: 'true',
    RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
    RENDER_SERVICE_TYPE: 'web',
    RENDER_GIT_BRANCH: 'functional-staging',
    RENDER_EXTERNAL_HOSTNAME: 'smartexit-staging.onrender.com',
    SMARTEXIT_DEPLOYMENT_ENV: 'staging',
  };
  const request = new NextRequest('https://0.0.0.0/api/admin/demo/providers/BINANCE/credential-storage', {
    headers: { host: 'smartexit-staging.onrender.com' },
  });
  const requestHostname = resolveRequestHostname(request);
  assert.equal(requestHostname, 'smartexit-staging.onrender.com');
  assert.deepEqual(getAdminDemoDeploymentBlockers(render, requestHostname), []);
  assert.equal(isApprovedAdminDemoDeployment(render, requestHostname), true);

  const internalBindOnly = new NextRequest('https://0.0.0.0/api/admin/demo/providers/BINANCE/credential-storage', {
    headers: {},
  });
  assert.equal(resolveRequestHostname(internalBindOnly), '0.0.0.0');
  assert.deepEqual(getAdminDemoDeploymentBlockers(render, resolveRequestHostname(internalBindOnly)),
    ['RENDER_HOSTNAME_MISMATCH']);
});

test('reports non-sensitive Render identity blocker codes without relaxing the gate', () => {
  const render = {
    ...staging,
    RENDER: 'true',
    RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
    RENDER_SERVICE_TYPE: 'web',
    RENDER_GIT_BRANCH: 'functional-staging',
    RENDER_EXTERNAL_HOSTNAME: 'smartexit-staging.onrender.com',
    SMARTEXIT_DEPLOYMENT_ENV: 'staging',
  };
  assert.deepEqual(getAdminDemoDeploymentBlockers(render, 'smartexit-staging.onrender.com'), []);
  assert.deepEqual(getAdminDemoDeploymentBlockers(render, '0.0.0.0'), ['RENDER_HOSTNAME_MISMATCH']);
  assert.deepEqual(getAdminDemoDeploymentBlockers(render, 'forged-staging.onrender.com'), ['RENDER_HOSTNAME_MISMATCH']);
  assert.deepEqual(getAdminDemoDeploymentBlockers({
    ...render,
    RENDER_GIT_BRANCH: 'main',
  }, 'smartexit-staging.onrender.com'), ['RENDER_BRANCH_MISMATCH']);
  assert.deepEqual(getAdminDemoDeploymentBlockers({
    ...render,
    SUPABASE_DB_URL: 'postgresql://postgres.prod-ref@pooler.example:6543/postgres',
  }, 'smartexit-staging.onrender.com'), ['SERVER_DATABASE_PROJECT_MISMATCH']);
});

test('continues to require the exact Vercel Preview branch and hostname', () => {
  assert.equal(isApprovedAdminDemoDeployment(staging, 'staging.example'), true);
  assert.equal(isApprovedAdminDemoDeployment(staging, 'other.example'), false);
  assert.equal(isApprovedAdminDemoDeployment({
    ...staging,
    RENDER: 'true',
  }, 'staging.example'), false);
});

test('rejects unknown, production, mismatched and local targets', () => {
  for (const env of [
    { ...staging, VERCEL_ENV: 'production' },
    { ...staging, VERCEL_ENV: 'production', SMARTEXIT_DEPLOYMENT_ENV: 'staging' },
    { ...staging, VERCEL_ENV: ' Production ', SMARTEXIT_DEPLOYMENT_ENV: 'staging' },
    { ...staging, NEXT_PUBLIC_SUPABASE_URL: 'https://prod-ref.supabase.co' },
    { ...staging, SUPABASE_DB_URL: 'postgresql://postgres.prod-ref@pooler.example:6543/postgres' },
    { ...staging, SMARTEXIT_STAGING_SUPABASE_PROJECT_REF: '' },
    { ...staging, SMARTEXIT_PRODUCTION_SUPABASE_PROJECT_REF: 'stage-ref' },
    { ...staging, VERCEL_ENV: undefined, SMARTEXIT_DEPLOYMENT_ENV: 'local' },
  ]) {
    assert.equal(isApprovedAdminDemoStagingTarget(env), false);
  }
});

test('Preview release keeps remote execution disabled even with valid target and explicit confirmation', () => {
  const confirmation = 'RUN_BINANCE_DEMO_LIFECYCLE';
  assert.equal(isAdminDemoExecutionRequestApproved(staging, confirmation), false);
  assert.equal(
    isAdminDemoExecutionRequestApproved({
      ...staging,
      BINANCE_DEMO_REMOTE_TESTS_AUTHORIZED: 'false',
      BINANCE_FUTURES_DEMO_TRADING_ENABLED: 'false',
    }, confirmation),
    false,
  );
  for (const env of [
    { ...staging, BINANCE_DEMO_REMOTE_TESTS_AUTHORIZED: 'true' },
    { ...staging, BINANCE_DEMO_REMOTE_TESTS_AUTHORIZED: 'yes' },
    { ...staging, BINANCE_FUTURES_DEMO_TRADING_ENABLED: 'true' },
    { ...staging, BINANCE_FUTURES_TRADING_ENABLED: 'enabled' },
    { ...staging, BINANCE_FUTURES_LIVE_TRADING_APPROVED: 'TRUE ' },
    { ...staging, NEXT_PUBLIC_SUPABASE_URL: 'https://prod-ref.supabase.co' },
  ]) {
    assert.equal(isAdminDemoExecutionRequestApproved(env, confirmation), false);
  }
  assert.equal(isAdminDemoExecutionRequestApproved(staging, 'wrong confirmation'), false);
});
