import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const sourcePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'route.ts');
const source = fs.readFileSync(sourcePath, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
});
const calls = [];
const routeModule = new Module(sourcePath);
routeModule.filename = sourcePath;
routeModule.paths = Module._nodeModulePaths(path.dirname(sourcePath));
const originalLoad = Module._load;
class MockAuthError extends Error {}

try {
  Module._load = function load(request, parent, isMain) {
    if (request === 'next/server') {
      return {
        NextResponse: {
          json(body, init = {}) {
            return { status: init.status ?? 200, headers: init.headers, async json() { return body; } };
          },
        },
      };
    }
    if (request.endsWith('/lib/auth')) {
      return { AuthError: MockAuthError, async requireAdmin() { return { id: 8, role: 'admin' }; } };
    }
    if (request.endsWith('/lib/admin-read-rate-limit')) return { createAdminReadLimiter: () => () => true };
    if (request.endsWith('/lib/db')) {
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          return {
            rows: [{
              eligible_symbols: 2,
              saved_snapshots: 2,
              fresh_snapshots: 1,
              missing_snapshots: 0,
              stale_snapshots: 1,
              fresh_candles: 1,
              missing_candle_timestamps: 0,
              invalid_candle_timestamps: 0,
              stale_candles: 1,
              missing_snapshot_symbols: [],
              missing_candle_timestamp_symbols: ['ETHUSDT'],
              invalid_candle_timestamp_symbols: [],
              stale_candle_symbols: ['BTCUSDT'],
              latest_snapshot_at: '2026-12-11T00:00:00Z',
              latest_candle_close_at: '2026-12-10T23:45:00Z',
            }],
          };
        },
      };
    }
    if (request.endsWith('/lib/binance-rate-limit-db')) {
      return {
        async readPersistedBinanceCooldownSnapshot() {
          return { recorded: true, persistedState: 'OPEN', state: 'OPEN', cooldownUntil: 1, statusCode: 418, consecutiveTrips: 2, reasonPresent: true };
        },
      };
    }
    if (request.endsWith('/lib/worker-lease')) {
      return {
        async getWorkerHealthStatus() {
          return {
            status: 'ONLINE',
            source: 'DATABASE',
            checkedAt: '2026-12-11T00:00:00Z',
            lease: {
              status: 'ACTIVE',
              heartbeatAt: '2026-12-11T00:00:00Z',
              lastSuccessfulScanAt: '2026-12-10T23:59:00Z',
              safeMode: true,
              exchangeExecutionStatus: 'DISABLED',
              workerId: 'private-worker-id',
              hostname: 'private-host',
              pid: 123,
            },
            message: 'private worker diagnostics',
          };
        },
      };
    }
    if (request.endsWith('/lib/market-data/provider-registry')) {
      const tracker = (id) => ({ peekSnapshot: () => ({
        id, enabled: true, configured: true, circuitState: 'CLOSED', cooldownUntil: null,
        consecutiveFailures: 0, lastSuccessAt: 1, lastErrorAt: null, lastErrorSanitized: null,
        quota: { dailyLimit: null, dailyUsed: 0, minuteWeightLimit: null, minuteWeightUsed: 0, resetAt: null },
        capabilities: { liveCandles: true, liveTickers: true, instrumentDiscovery: true, historicalOnly: false, webSocket: true, supportedTimeframes: ['15m'] },
      }) });
      return {
        binanceTracker: tracker('binance'),
        coinapiTracker: tracker('coinapi'),
        cryptoDataDownloadTracker: tracker('cryptodatadownload'),
        binanceVisionTracker: tracker('binance-vision'),
      };
    }
    if (request.endsWith('/lib/ws-kline-engine')) {
      return {
        binanceWsKlineEngine: {
          getHealth() {
            return {
              state: 'STALE',
              activeConnections: 0,
              subscribedStreams: 0,
              lastMessageAt: null,
              closedCandlesReceived: 0,
              reconnectCount: 0,
              error: 'private websocket error',
            };
          },
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  routeModule._compile(compiled.outputText, sourcePath);
} finally {
  Module._load = originalLoad;
}

const environmentKeys = [
  'RENDER',
  'RENDER_SERVICE_ID',
  'RENDER_GIT_BRANCH',
  'RENDER_GIT_COMMIT',
  'SMARTEXIT_DEPLOYMENT_ENV',
  'DATABASE_URL',
  'SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY',
  'SMARTEXIT_STAGING_NEON_BRANCH_ID',
];

function withStagingEnvironment(t, identityOverride) {
  const previous = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of environmentKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.RENDER = 'true';
  process.env.RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
  process.env.RENDER_GIT_BRANCH = 'functional-staging';
  process.env.RENDER_GIT_COMMIT = 'a'.repeat(40);
  process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
  process.env.DATABASE_URL = 'postgresql://user:password@ep-staging.us-east-2.aws.neon.tech/smartexit';
  process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY =
    identityOverride ?? 'ep-staging.us-east-2.aws.neon.tech/smartexit';
  process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID = 'br-staging-verified';
}

test('unapproved database identity is blocked before any database or worker read', async (t) => {
  withStagingEnvironment(t, 'ep-production.us-east-2.aws.neon.tech/smartexit');
  calls.length = 0;

  const response = await routeModule.exports.GET();

  assert.equal(response.status, 409);
  assert.equal(calls.length, 0);
  const body = await response.json();
  assert.equal(body.data.database.identityApproved, false);
});

test('known Production Neon branch is blocked before any database or worker read', async (t) => {
  withStagingEnvironment(t);
  process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID = 'br-red-block-bizcjxvp';
  calls.length = 0;

  const response = await routeModule.exports.GET();

  assert.equal(response.status, 409);
  assert.equal(calls.length, 0);
  const body = await response.json();
  assert.equal(body.data.database.identityApproved, false);
});

test('approved Staging diagnostics return exact deployment and freshness without exposing secrets or writing', async (t) => {
  withStagingEnvironment(t);
  calls.length = 0;

  const response = await routeModule.exports.GET();

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.deployment.sha, 'a'.repeat(40));
  assert.equal(body.data.database.identityApproved, true);
  assert.equal(body.data.scannerFreshness.status, 'warning');
  assert.equal(body.data.scannerFreshness.eligibleSymbols, 2);
  assert.deepEqual(body.data.scannerFreshness.missingCandleTimestampSymbols, ['ETHUSDT']);
  assert.deepEqual(body.data.scannerFreshness.staleCandleSymbols, ['BTCUSDT']);
  assert.equal(body.data.worker.status, 'ONLINE');
  assert.equal(body.data.worker.executionStatus, 'DISABLED');
  assert.equal('workerId' in body.data.worker, false);
  assert.equal('hostname' in body.data.worker, false);
  assert.equal(body.data.marketData.webSocket.errorPresent, true);
  assert.equal(body.data.marketData.source, 'in-process health snapshots; no provider requests made');
  assert.equal(JSON.stringify(body).includes('private worker diagnostics'), false);
  assert.equal(JSON.stringify(body).includes('private websocket error'), false);
  assert.equal(calls.length, 2);
  assert.equal(calls.some((call) => /^WITH\b/i.test(call.sql.trim())), true);
  assert.equal(calls.some((call) => /INSERT\s+INTO\s+public\.app_settings/i.test(call.sql)), false);
});
