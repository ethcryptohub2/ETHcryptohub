import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const httpFile = path.resolve('lib/http.ts');
const httpModule = new Module(httpFile);
httpModule.filename = httpFile;
httpModule.paths = Module._nodeModulePaths(process.cwd());
httpModule._compile(ts.transpileModule(readFileSync(httpFile, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, httpFile);
const http = httpModule.exports;

test('approved read gate is exact and claim-protected', async t => {
  const filename = path.resolve('app/api/admin/demo/providers/[provider]/approved-read/route.ts');
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const require = mod.require.bind(mod);
  let actor = 7;
  class Rejected extends Error {
    constructor(message, status = 422) { super(message); this.status = status; }
  }
  const wrap = operation => operation({ id: actor }).then(data => Response.json({ data })).catch(error =>
    Response.json({ error: error.message }, { status: error.status || 500 }));
  const mocks = {
    '../../_shared': {
      AdminDemoRequestValidationError: Rejected,
      withAdmin: wrap, withMutation: (_request, operation) => wrap(operation),
      resolveProvider: async (_request, provider) => ({ provider, environment: 'DEMO' }),
    },
    '../../../../../../../lib/admin-demo-staging-policy': { isApprovedAdminDemoDeployment: () => true },
    '../../../../../../../lib/admin-demo-provider-security': { AdminDemoProviderSecurityError: Rejected },
    '../../../../../../../lib/admin-demo-read-transport': {
      supportsApprovedDemoRead: provider => provider !== 'BITGET',
      createApprovedDemoReadTransport: () => async () => new Response(JSON.stringify({}), { status: 200 }),
    },
    '../../../../../../../lib/binance-credentials': { isCredentialEncryptionConfigured: () => true, decryptCredential: (v) => `dec:${v}` },
    '../../../../../../../lib/db': { query: async () => { throw new Error('relation "admin_demo_read_claims" does not exist'); } },
    '../../../../../../../lib/http': http,
  };
  mod.require = key => key in mocks ? mocks[key] : require(key);
  mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  const { GET, POST } = mod.exports;
  const env = {
    VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'functional-staging', VERCEL_URL: 'staging.example',
    VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40), SMARTEXIT_STAGING_SUPABASE_PROJECT_REF: 'ghecpkpaxbrvehquhzkr',
    SMARTEXIT_ADMIN_DEMO_READ_APPROVED_SHA: 'a'.repeat(40), SMARTEXIT_ADMIN_DEMO_READ_APPROVED_PROVIDER: 'BINANCE',
    SMARTEXIT_ADMIN_DEMO_READ_APPROVED_ADMIN_ID: '7',
    SMARTEXIT_ADMIN_DEMO_READ_APPROVED_UNTIL: new Date(Date.now() + 60_000).toISOString(),
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const context = { params: Promise.resolve({ provider: 'BINANCE' }) };
  const request = {
    nextUrl: new URL('https://staging.example'),
    body: null,
    headers: { get: (name) => name.toLowerCase() === 'host' ? 'staging.example' : null },
    signal: new AbortController().signal,
  };

  const getBody = (await (await GET(request, context)).json()).data;
  assert.equal(getBody.state, 'READY');
  assert.equal(getBody.enabled, true);
  assert.equal(getBody.claimRequired, true);

  actor = 8;
  assert.equal((await POST(request, context)).status, 503);
  actor = 7;
  assert.equal((await POST({ ...request, body: '{}' }, context)).status, 422);
  const missingTable = await POST(request, context);
  assert.equal(missingTable.status, 503);
  const msg = (await missingTable.json()).error;
  assert.match(msg, /migration|claim/i);
});
