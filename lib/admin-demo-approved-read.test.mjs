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
  let claim = null;
  let claimTableAvailable = false;
  let signedReads = 0;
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
      createApprovedDemoReadTransport: () => async () => {
        signedReads++;
        return new Response(JSON.stringify({}), { status: 200 });
      },
    },
    '../../../../../../../lib/binance-credentials': { isCredentialEncryptionConfigured: () => true, decryptCredential: (v) => `dec:${v}` },
    '../../../../../../../lib/db': { query: async sql => {
      if (!claimTableAvailable) throw new Error('relation "admin_demo_read_claims" does not exist');
      if (sql.includes('INSERT INTO public.admin_demo_read_claims')) {
        if (claim) return { rows: [] };
        claim = { id: 1, consumed_at: null, result_status: null };
        return { rows: [claim] };
      }
      if (sql.includes('SELECT id, consumed_at')) return { rows: claim ? [claim] : [] };
      if (sql.includes('FROM public.admin_demo_exchange_credentials')) return {
        rows: [{ api_key_ciphertext: 'key', secret_key_ciphertext: 'secret', owner_confirmed_at: 'confirmed' }],
      };
      return { rows: [] };
    } },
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

  claimTableAvailable = true;
  const attempts = await Promise.all([POST(request, context), POST(request, context)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  assert.equal(signedReads, 4);
  const claimed = (await (await GET(request, context)).json()).data;
  assert.equal(claimed.state, 'CLAIM_ALREADY_CONSUMED');
  assert.equal(claimed.enabled, false);
});

test('scoped historical audit job checkpoints in app_settings, enforces single-flight lock & replay protection, and resumes across batches', async t => {
  const filename = path.resolve('app/api/admin/demo/providers/[provider]/approved-read/route.ts');
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const require = mod.require.bind(mod);

  let claim = null;
  const appSettings = new Map();
  let signedReads = 0;

  class Rejected extends Error {
    constructor(message, status = 422) { super(message); this.status = status; }
  }
  const wrap = operation => operation({ id: 2 }).then(data => Response.json({ data })).catch(error =>
    Response.json({ error: error.message }, { status: error.status || 500 }));

  const mocks = {
    '../../_shared': {
      AdminDemoRequestValidationError: Rejected,
      withAdmin: wrap,
      withMutation: (_request, operation) => wrap(operation),
      resolveProvider: async (_request, provider) => ({ provider, environment: 'DEMO' }),
    },
    '../../../../../../../lib/admin-demo-staging-policy': { isApprovedAdminDemoDeployment: () => true },
    '../../../../../../../lib/admin-demo-provider-security': { AdminDemoProviderSecurityError: Rejected },
    '../../../../../../../lib/admin-demo-read-transport': {
      supportsApprovedDemoRead: () => true,
      createApprovedDemoReadTransport: () => async (url) => {
        signedReads += 1;
        const u = new URL(String(url));
        const p = u.pathname;
        const sym = u.searchParams.get('symbol') ?? 'ETHUSDT';
        if (p === '/fapi/v3/account') {
          return Response.json({ canTrade: true, totalWalletBalance: '1000', availableBalance: '900', assets: [] });
        }
        if (p === '/fapi/v2/positionRisk') {
          return Response.json([]);
        }
        if (p === '/fapi/v1/openOrders') {
          return Response.json([]);
        }
        if (p === '/fapi/v1/openAlgoOrders') {
          return Response.json([]);
        }
        if (p === '/fapi/v1/allAlgoOrders') {
          return new Response('Not Found', { status: 404 });
        }
        if (p === '/fapi/v1/userTrades') {
          return Response.json([
            { id: `${sym}-1`, orderId: sym === 'ETHUSDT' ? '1001' : '2001', symbol: sym, side: 'BUY', price: '100', qty: '1', realizedPnl: '0', commission: '0.1', commissionAsset: 'USDT', time: 1733300000000 },
            { id: `${sym}-2`, orderId: sym === 'ETHUSDT' ? '1002' : '2002', symbol: sym, side: 'SELL', price: '110', qty: '1', realizedPnl: '10', commission: '0.1', commissionAsset: 'USDT', time: 1733300060000 },
          ]);
        }
        if (p === '/fapi/v1/income') {
          return Response.json([
            { tranId: `${sym}-inc`, symbol: sym, incomeType: 'REALIZED_PNL', income: '10', asset: 'USDT', time: 1733300060000, tradeId: `${sym}-2` },
          ]);
        }
        if (p === '/fapi/v1/allOrders') {
          return Response.json([
            { orderId: sym === 'ETHUSDT' ? '1001' : '2001', clientOrderId: `e-${sym}`, symbol: sym, side: 'BUY', status: 'FILLED' },
            { orderId: sym === 'ETHUSDT' ? '1002' : '2002', clientOrderId: `ec-${sym}`, symbol: sym, side: 'SELL', status: 'FILLED' },
          ]);
        }
        return Response.json([]);
      },
    },
    '../../../../../../../lib/binance-credentials': { isCredentialEncryptionConfigured: () => true, decryptCredential: (v) => `dec:${v}` },
    '../../../../../../../lib/db': {
      query: async (sql, params = []) => {
        if (sql.includes('INSERT INTO public.admin_demo_read_claims')) {
          if (claim) return { rows: [] };
          claim = { id: 10, consumed_at: null, result_status: null };
          return { rows: [claim] };
        }
        if (sql.includes('UPDATE public.admin_demo_read_claims')) {
          if (claim) {
            if (sql.includes("'AUDIT_IN_PROGRESS'")) claim.result_status = 'AUDIT_IN_PROGRESS';
            else {
              claim.result_status = 'COMPLETED';
              claim.consumed_at = new Date().toISOString();
            }
          }
          return { rows: [] };
        }
        if (sql.includes('SELECT id, consumed_at')) {
          return { rows: claim ? [claim] : [] };
        }
        if (sql.includes('FROM public.admin_demo_exchange_credentials')) {
          return { rows: [{ api_key_ciphertext: 'k', secret_key_ciphertext: 's', owner_confirmed_at: 'ok' }] };
        }
        if (sql.includes('COUNT(*) FILTER')) {
          return {
            rows: [{ closed_pending: '2', failed_pending: '1', protection_failed_pending: '0', open_positions: '1', reconciled: '0' }],
          };
        }
        if (sql.includes('GROUP BY symbol')) {
          return {
            rows: [
              { symbol: 'ETHUSDT', min_time: '2026-12-04T08:00:00Z', max_time: '2026-12-04T09:00:00Z' },
              { symbol: 'SOLUSDT', min_time: '2026-12-04T08:00:00Z', max_time: '2026-12-04T09:00:00Z' },
            ],
          };
        }
        if (sql.includes('FROM public.trade_executions')) {
          return {
            rows: [
              {
                id: '1', user_id: 2, symbol: 'ETHUSDT', side: 'LONG', execution_status: 'CLOSED', reconciliation_status: 'PENDING',
                binance_order_id: '1001', client_order_id: 'e-ETHUSDT', exit_order_id: '1002', exit_client_order_id: 'ec-ETHUSDT',
                created_at: '2026-12-04T08:00:00Z', closed_at: '2026-12-04T09:00:00Z',
              },
              {
                id: '2', user_id: 2, symbol: 'SOLUSDT', side: 'LONG', execution_status: 'CLOSED', reconciliation_status: 'PENDING',
                binance_order_id: '2001', client_order_id: 'e-SOLUSDT', exit_order_id: '2002', exit_client_order_id: 'ec-SOLUSDT',
                created_at: '2026-12-04T08:00:00Z', closed_at: '2026-12-04T09:00:00Z',
              },
              {
                id: '3', user_id: 2, symbol: 'ETHUSDT', side: 'LONG', execution_status: 'FAILED', reconciliation_status: 'PENDING',
                client_order_id: 'failed-3',
              },
              {
                id: '259', user_id: 2, symbol: 'BTCUSDT', side: 'LONG', execution_status: 'PROTECTED', reconciliation_status: 'PENDING',
                quantity: '0.1', entry_price: '60000',
              },
            ],
          };
        }
        if (sql.includes('SELECT value_json FROM public.app_settings')) {
          const val = appSettings.get(params[0]);
          return { rows: val ? [{ value_json: val }] : [] };
        }
        if (sql.includes('INSERT INTO public.app_settings')) {
          appSettings.set(params[0], JSON.parse(params[1]));
          return { rows: [] };
        }
        if (sql.includes("jsonb_set(value_json, '{singleFlightLock}'")) {
          const key = params[0];
          const existing = appSettings.get(key);
          if (!existing) return { rows: [] };
          if (sql.includes("value_json->>'status' = 'IN_PROGRESS'")) {
            if (existing.status !== 'IN_PROGRESS') return { rows: [] };
            if (existing.approvalSha !== params[2] || existing.approvalUntil !== params[3]) return { rows: [] };
            if (params[4] && existing.jobId !== params[4]) return { rows: [] };
            if (existing.singleFlightLock && Date.parse(existing.singleFlightLock.expiresAt) >= Date.now()) {
              return { rows: [] };
            }
            existing.singleFlightLock = JSON.parse(params[1]);
            return { rows: [{ value_json: JSON.parse(JSON.stringify(existing)) }] };
          }
          // Release lock
          if (existing.singleFlightLock?.lockToken === params[1]) {
            existing.singleFlightLock = null;
          }
          return { rows: [] };
        }
        return { rows: [] };
      },
    },
    '../../../../../../../lib/http': http,
  };

  mod.require = key => key in mocks ? mocks[key] : require(key);
  mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  const { GET, POST } = mod.exports;

  const env = {
    VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'functional-staging', VERCEL_URL: 'staging.example',
    VERCEL_GIT_COMMIT_SHA: 'b'.repeat(40), SMARTEXIT_STAGING_SUPABASE_PROJECT_REF: 'ghecpkpaxbrvehquhzkr',
    SMARTEXIT_ADMIN_DEMO_READ_APPROVED_SHA: 'b'.repeat(40), SMARTEXIT_ADMIN_DEMO_READ_APPROVED_PROVIDER: 'BINANCE',
    SMARTEXIT_ADMIN_DEMO_READ_APPROVED_ADMIN_ID: '2',
    SMARTEXIT_ADMIN_DEMO_READ_APPROVED_UNTIL: new Date(Date.now() + 60_000).toISOString(),
  };
  for (const [k, v] of Object.entries(env)) {
    const prev = process.env[k];
    process.env[k] = v;
    t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; });
  }

  const context = { params: Promise.resolve({ provider: 'BINANCE' }) };
  const makeReq = (urlPath, bodyObj = null) => ({
    nextUrl: new URL(`https://staging.example${urlPath}`),
    body: bodyObj ? JSON.stringify(bodyObj) : null,
    headers: { get: (name) => name.toLowerCase() === 'host' ? 'staging.example' : null },
    signal: new AbortController().signal,
  });

  // Batch 0: START_HISTORICAL_AUDIT with small maxRequests=6 (4 live + partial symbol 1)
  const startRes = await POST(makeReq('/api/admin/demo/providers/BINANCE/approved-read', {
    action: 'START_HISTORICAL_AUDIT',
    maxRequests: 6,
  }), context);
  assert.equal(startRes.status, 200);
  const startData = (await startRes.json()).data;
  assert.equal(startData.status, 'IN_PROGRESS');
  assert.equal(startData.batchSeq, 0);
  assert.equal(startData.nextBatchSeq, 1);
  assert.equal(startData.dbCounts.closedPending, 2);
  assert.equal(startData.dbCounts.failedPending, 1);
  assert.equal(startData.dbCounts.openPositions, 1);
  assert.equal(startData.readOnly, true);
  assert.equal(startData.writesPerformed, 0);

  // Starting a second audit with same approval claim fails with 409
  const duplicateStart = await POST(makeReq('/api/admin/demo/providers/BINANCE/approved-read', {
    action: 'START_HISTORICAL_AUDIT',
    maxRequests: 6,
  }), context);
  assert.equal(duplicateStart.status, 409);

  // GET status reflects AUDIT_IN_PROGRESS
  const statusRes = await GET(makeReq('/api/admin/demo/providers/BINANCE/approved-read?mode=audit-status'), context);
  assert.equal(statusRes.status, 200);
  const statusData = (await statusRes.json()).data;
  assert.equal(statusData.state, 'AUDIT_IN_PROGRESS');
  assert.equal(statusData.auditJob.jobId, startData.jobId);

  // Replay of batchSeq=0 is rejected with 409
  const replayRes = await POST(makeReq('/api/admin/demo/providers/BINANCE/approved-read', {
    action: 'RESUME_HISTORICAL_AUDIT',
    jobId: startData.jobId,
    expectedBatchSeq: 0,
    maxRequests: 6,
  }), context);
  assert.equal(replayRes.status, 409);

  // Single-flight lock conflict simulation: hold lock & verify 409
  const jobKey = `admin_demo_audit_job:${'b'.repeat(40)}:BINANCE:2`;
  const heldJob = appSettings.get(jobKey);
  heldJob.singleFlightLock = { lockToken: 'held', lockedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString() };
  const conflictRes = await POST(makeReq('/api/admin/demo/providers/BINANCE/approved-read', {
    action: 'RESUME_HISTORICAL_AUDIT',
    jobId: startData.jobId,
    expectedBatchSeq: 1,
    maxRequests: 6,
  }), context);
  assert.equal(conflictRes.status, 409);
  heldJob.singleFlightLock = null;

  // Resume batches until COMPLETED
  let lastData = startData;
  let loops = 0;
  while (lastData.status === 'IN_PROGRESS') {
    loops += 1;
    assert.ok(loops < 10);
    const resumeRes = await POST(makeReq('/api/admin/demo/providers/BINANCE/approved-read', {
      action: 'RESUME_HISTORICAL_AUDIT',
      jobId: startData.jobId,
      expectedBatchSeq: lastData.nextBatchSeq,
      maxRequests: 6,
    }), context);
    assert.equal(resumeRes.status, 200);
    lastData = (await resumeRes.json()).data;
  }

  assert.equal(lastData.status, 'COMPLETED');
  assert.equal(lastData.remainingSymbols, 0);
  assert.equal(lastData.preview.counts.verified, 3); // 2 CLOSED + 1 FAILED confirmed no-fills
  assert.equal(lastData.preview.openPositionsCount, 1);
  assert.ok(appSettings.has('smartexit_demo_audit_latest_preview:BINANCE:DEMO'));
  assert.ok(signedReads > 4);

  // Once COMPLETED, any further RESUME is rejected with 409
  const afterComplete = await POST(makeReq('/api/admin/demo/providers/BINANCE/approved-read', {
    action: 'RESUME_HISTORICAL_AUDIT',
    jobId: startData.jobId,
  }), context);
  assert.equal(afterComplete.status, 409);

  const finalGet = await GET(makeReq('/api/admin/demo/providers/BINANCE/approved-read'), context);
  assert.equal((await finalGet.json()).data.state, 'CLAIM_ALREADY_CONSUMED');
});
