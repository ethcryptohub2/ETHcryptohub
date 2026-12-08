import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

class MockAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const originalLoad = Module._load;

function compileModule(relativePath, mocks) {
  Module._load = function loadFixture(request, parent, isMain) {
    for (const [suffix, impl] of Object.entries(mocks)) {
      if (request === suffix || request.endsWith(suffix)) return impl;
      if (suffix === '/lib/db' && request === '../db' && parent?.filename?.includes('social-automation')) {
        return impl;
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const filename = fileURLToPath(new URL(relativePath, import.meta.url));
    const mod = new Module(filename);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(process.cwd());
    mod._compile(
      ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText,
      filename,
    );
    return mod.exports;
  } finally {
    Module._load = originalLoad;
  }
}

function makeJsonReq(body, method = 'POST') {
  return {
    method,
    headers: new Headers({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'ok' }),
    async json() {
      return body;
    },
  };
}

test('Admin Square manual controls (edit, schedule, cancel, publish) enforce auth/CSRF and update queue safely', async () => {
  const ctx = {
    role: 'admin',
    csrfValid: true,
    queries: [],
    updateRowCount: 1,
    publishResult: {
      ok: true,
      httpStatus: 200,
      status: 'DRY_RUN',
      postId: null,
      publicUrl: null,
      chartAttached: true,
      errorReason: null,
    },
  };

  const mocks = {
    '/lib/auth': {
      AuthError: MockAuthError,
      async requireAdmin() {
        if (ctx.role === 'unauthenticated') throw new MockAuthError(401, 'Authentication required.');
        if (ctx.role !== 'admin') throw new MockAuthError(403, 'Admin access required.');
        return { id: 'admin-42', role: 'admin' };
      },
    },
    '/lib/http': { validCsrf: () => ctx.csrfValid },
    '/lib/db': {
      async query(sql, values) {
        ctx.queries.push({ sql, values });
        if (sql.includes('FROM public.square_post_queue q')) {
          return {
            rowCount: 1,
            rows: [{
              status: 'PENDING',
              event_id: '20',
              signal_id: '30',
              event_type: 'ENTRY_TRIGGERED',
              maximum_signal_age_seconds: 300,
              publishing_mode: 'MANUAL_APPROVAL',
              payload: {
                publicSignalId: 'SE-30',
                signalSnapshotSource: 'public.market_signals',
                symbol: 'BTCUSDT',
                side: 'LONG',
                strategy: 'STANDARD',
                timeframe: '15m',
                entryPrice: '95000',
                entryZoneLow: '94900',
                entryZoneHigh: '95100',
                tp1: '96000',
                tp2: '97500',
                tp3: '99000',
                stopLoss: '94000',
                generatedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                marketObservationOnly: true,
              },
            }],
          };
        }
        if (sql.includes('FROM public.market_signals')) {
          return {
            rowCount: 1,
            rows: [{
              id: '30',
              signal_key: 'sig-30',
              scanner_type: 'STANDARD',
              symbol: 'BTCUSDT',
              side: 'LONG',
              timeframe: '15m',
              status: 'ACTIVE',
              entry_status: 'ENTERED',
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              quality_decision_id: '40',
              quality_score: 90,
              quality_approved: true,
            }],
          };
        }
        if (sql.includes('FROM public.signal_quality_decisions')) {
          return {
            rowCount: 1,
            rows: [{
              id: '40',
              signal_key: 'sig-30',
              quality_score: 90,
              risk_reward: '3.2',
              deterministic_approved: true,
              decision_status: 'APPROVE',
              risk_flags: [],
              reasons: [],
              ai_advisory: { source: 'AI_HUB', decision: 'APPROVE' },
            }],
          };
        }
        if (sql.includes('FROM public.signal_quality_settings')) {
          return { rowCount: 1, rows: [{ minimum_quality_score: 85, minimum_risk_reward: 2 }] };
        }
        if (sql.includes('FROM public.ai_supervisor_settings')) {
          return { rowCount: 1, rows: [{ emergency_stop: true, external_calls_enabled: false }] };
        }
        if (sql.includes('FROM public.ai_advisory_agents')) {
          return { rowCount: 1, rows: [{ enabled: false }] };
        }
        if (sql.includes('FROM public.square_signal_events sse')) {
          return { rowCount: 1, rows: [{ event_type: 'ENTRY_REACHED', metadata: { priceSource: 'BINANCE_USDM_KLINES_HIGH_LOW' } }] };
        }
        if (sql.includes('AS exists') && sql.includes('FROM public.square_post_history')) {
          return { rowCount: 1, rows: [{ exists: false }] };
        }
        if (sql.includes('RETURNING id::TEXT AS id, content')) {
          return ctx.updateRowCount
            ? { rowCount: 1, rows: [{ id: String(values[0]), content: values[1] }] }
            : { rowCount: 0, rows: [] };
        }
        if (sql.includes('RETURNING id::TEXT AS id, scheduled_for')) {
          return ctx.updateRowCount
            ? { rowCount: 1, rows: [{ id: String(values[0]), scheduled_for: values[1] }] }
            : { rowCount: 0, rows: [] };
        }
        if (sql.includes('RETURNING id::TEXT AS id')) {
          return ctx.updateRowCount ? { rowCount: 1, rows: [{ id: String(values[0]) }] } : { rowCount: 0, rows: [] };
        }
        return { rowCount: 1, rows: [] };
      },
    },
    '/workers/square-publisher-worker': {
      async executeSquareJobById(queueId, adminId) {
        ctx.lastManualPublish = { queueId, adminId };
        return ctx.publishResult;
      },
    },
  };

  const editRoute = compileModule('../app/api/admin/square/edit/route.ts', mocks);
  const scheduleRoute = compileModule('../app/api/admin/square/schedule/route.ts', mocks);
  const cancelRoute = compileModule('../app/api/admin/square/cancel/route.ts', mocks);
  const publishRoute = compileModule('../app/api/admin/square/publish/route.ts', mocks);

  ctx.csrfValid = false;
  assert.equal((await editRoute.POST(makeJsonReq({ queueId: 10, content: 'Edited post text #SmartExit' }))).status, 403);
  assert.equal((await scheduleRoute.POST(makeJsonReq({ queueId: 10, scheduledFor: new Date(Date.now() + 600_000).toISOString() }))).status, 403);
  assert.equal((await cancelRoute.POST(makeJsonReq({ queueId: 10 }))).status, 403);
  assert.equal((await publishRoute.POST(makeJsonReq({ queueId: 10 }))).status, 403);

  ctx.csrfValid = true;
  ctx.role = 'user';
  assert.equal((await editRoute.POST(makeJsonReq({ queueId: 10, content: 'Edited post text' }))).status, 403);
  ctx.role = 'admin';

  // Edit saves custom_content_edited=TRUE and logs POST_EDITED
  const editRes = await editRoute.POST(makeJsonReq({ queueId: 10, content: 'Edited BTCUSDT update #SmartExit' }));
  assert.equal(editRes.status, 200);
  const editBody = await editRes.json();
  assert.equal(editBody.custom_content_edited, true);
  assert.ok(ctx.queries.some((q) => q.sql.includes('custom_content_edited=TRUE')));
  assert.ok(ctx.queries.some((q) => q.sql.includes("'POST_EDITED'")));

  // Schedule rejects past timestamps and persists future ones
  const pastRes = await scheduleRoute.POST(makeJsonReq({ queueId: 10, scheduledFor: new Date(Date.now() - 300_000).toISOString() }));
  assert.equal(pastRes.status, 422);
  const futureIso = new Date(Date.now() + 1_800_000).toISOString();
  const schedRes = await scheduleRoute.POST(makeJsonReq({ queueId: 10, scheduledFor: futureIso }));
  assert.equal(schedRes.status, 200);
  assert.ok(ctx.queries.some((q) => q.sql.includes("status='SCHEDULED'")));
  assert.ok(ctx.queries.some((q) => q.sql.includes("'POST_SCHEDULED'")));

  // Cancel sets CANCELLED + cancelled_by_admin_id
  const cancelRes = await cancelRoute.POST(makeJsonReq({ queueId: 10, reason: 'Operator skipped' }));
  assert.equal(cancelRes.status, 200);
  assert.ok(ctx.queries.some((q) => q.sql.includes("status='CANCELLED'") && q.sql.includes('cancelled_by_admin_id')));

  // Publish delegates safely and respects status codes
  const pubRes = await publishRoute.POST(makeJsonReq({ queueId: 10 }));
  assert.equal(pubRes.status, 200);
  assert.deepEqual(ctx.lastManualPublish, { queueId: '10', adminId: 'admin-42' });
  ctx.publishResult = { ok: false, httpStatus: 409, status: 'STALE', postId: null, publicUrl: null, chartAttached: false, errorReason: 'Signal expired.' };
  assert.equal((await publishRoute.POST(makeJsonReq({ queueId: 10 }))).status, 409);
});

test('Settings allows 30m default & custom posting intervals up to 24h, and Health exposes scheduler countdown & failure reason', async () => {
  const healthQueries = [];
  const mocks = {
    '/lib/auth': {
      AuthError: MockAuthError,
      async requireAdmin() {
        return { id: 'admin-1', role: 'admin' };
      },
    },
    '/lib/http': { validCsrf: () => true },
    '/lib/db': {
      async query(sql, values) {
        healthQueries.push({ sql, values });
        if (sql.includes('SELECT * FROM public.square_settings')) {
          return { rows: [{ id: 1, daily_post_limit: 50, minimum_interval_seconds: 1800, publishing_mode: 'DRY_RUN', master_auto_trigger: false }] };
        }
        if (sql.includes('square_worker_heartbeats')) {
          return {
            rows: [{
              worker_id: 'square-render-web',
              status: 'DEGRADED',
              last_seen_at: new Date().toISOString(),
              last_error: 'Binance API 403 key error',
            }],
          };
        }
        if (sql.includes('GROUP BY status')) {
          return { rows: [{ status: 'PENDING', count: 5 }, { status: 'SCHEDULED', count: 2 }] };
        }
        if (sql.includes('WHERE created_at >= CURRENT_DATE')) {
          return { rows: [{ published: 1, average_latency_ms: 420, last_successful_post: new Date().toISOString() }] };
        }
        if (sql.includes('square_daily_quota')) {
          return { rows: [{ posts_reserved: 0, posts_published: 1, posts_unknown: 0, media_uploaded: 1 }] };
        }
        if (sql.includes("FROM public.square_post_history") && sql.includes("ORDER BY created_at DESC")) {
          return {
            rows: [{
              post_id: 'sq-999',
              public_url: 'https://www.binance.com/square/post/sq-999',
              created_at: new Date(Date.now() - 120_000).toISOString(),
            }],
          };
        }
        if (sql.includes("WHERE q.status IN ('SCHEDULED','PENDING','RETRY_SCHEDULED','AWAITING_APPROVAL')")) {
          return {
            rows: [{
              id: '77',
              symbol: 'ETHUSDT',
              event_type: 'ENTRY_TRIGGERED',
              status: 'SCHEDULED',
              next_attempt_at: new Date(Date.now() + 300_000).toISOString(),
              scheduled_for: new Date(Date.now() + 300_000).toISOString(),
            }],
          };
        }
        return { rows: [{ error_code: 'API_ERROR', error_reason: 'Square rejected media', updated_at: new Date().toISOString() }] };
      },
    },
  };

  const settingsRoute = compileModule('../app/api/admin/square/settings/route.ts', mocks);
  const healthRoute = compileModule('../app/api/admin/square/health/route.ts', mocks);

  const validCustomSettings = {
    masterAutoTrigger: false,
    emergencyStop: false,
    publishingMode: 'DRY_RUN',
    standardEnabled: true,
    highRiskEnabled: true,
    longEnabled: true,
    shortEnabled: true,
    chartAttachmentEnabled: true,
    arrowsEnabled: true,
    automaticCashtags: true,
    customHashtagsEnabled: true,
    customHashtags: ['#SmartExit'],
    watermarkText: 'ETHcryptohub',
    chartTheme: 'dark',
    chartTimeframe: '15m',
    candleCount: 80,
    imageWidth: 1080,
    imageHeight: 1080,
    chartFailureBehavior: 'TEXT_ONLY',
    maximumSignalAgeSeconds: 300,
    minimumIntervalSeconds: 5400, // 90 minutes custom interval
    dailyPostLimit: 100,
    dailyMediaLimit: 400,
    reserveFinalOutcomes: 10,
    eventToggles: { ENTRY_READY: true },
    notificationPreferences: { publish_succeeded: true, publish_failed: true, quota_exhausted: true, worker_failed: true },
    publishingSchedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
    templates: {},
  };

  const putRes = await settingsRoute.PUT(makeJsonReq(validCustomSettings, 'PUT'));
  assert.equal(putRes.status, 200);

  const healthRes = await healthRoute.GET();
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.scheduler.minimumIntervalSeconds, 1800);
  assert.equal(healthBody.scheduler.lastSuccessfulPostId, 'sq-999');
  assert.equal(healthBody.scheduler.lastSuccessfulPostUrl, 'https://www.binance.com/square/post/sq-999');
  assert.equal(healthBody.scheduler.exactFailureReason, 'Binance API 403 key error');
  assert.ok(Date.parse(healthBody.scheduler.nextPublishAt) > Date.now());
  assert.equal(healthBody.counters.scheduledPosts, 2);
});

test('Worker enforces minimum interval before chart upload, decrements retry count, and constructs Square fallback URLs', async () => {
  const queries = [];
  let chartCalled = false;
  let publishCalled = false;
  const workerMod = compileModule('../workers/square-publisher-worker.ts', {
    '/lib/db': {
      async query(sql, values = []) {
        queries.push({ sql, values });
        if (sql.includes('SELECT * FROM public.square_settings')) {
          return {
            rows: [{
              emergency_stop: false,
              master_auto_trigger: true,
              applied_template_version: 1,
              publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
              standard_enabled: true,
              high_risk_enabled: true,
              long_enabled: true,
              short_enabled: true,
              custom_hashtags: ['#SmartExit'],
              custom_hashtags_enabled: true,
              automatic_cashtags: true,
              watermark_text: 'ETHcryptohub',
              chart_attachment_enabled: true,
              arrows_enabled: true,
              chart_timeframe: '15m',
              candle_count: 80,
              image_width: 1080,
              image_height: 1080,
              chart_theme: 'dark',
              chart_failure_behavior: 'TEXT_ONLY',
              maximum_signal_age_seconds: 300,
              minimum_interval_seconds: 1800,
              event_toggles: { ENTRY_TRIGGERED: true },
              publishing_schedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
              templates: {},
            }],
          };
        }
        if (sql.includes('SELECT status,expires_at FROM public.market_signals')) {
          return { rows: [{ status: 'ACTIVE', expires_at: new Date(Date.now() + 600_000).toISOString() }] };
        }
        if (sql.includes('FROM public.market_signals')) {
          return {
            rows: [{
              id: '555',
              signal_key: 'sig-555',
              scanner_type: 'STANDARD',
              symbol: 'SOLUSDT',
              side: 'LONG',
              timeframe: '15m',
              status: 'ACTIVE',
              entry_status: 'ENTERED',
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              quality_decision_id: '556',
              quality_score: 91,
              quality_approved: true,
            }],
          };
        }
        if (sql.includes('FROM public.signal_quality_decisions')) {
          return {
            rows: [{
              id: '556',
              signal_key: 'sig-555',
              quality_score: 91,
              risk_reward: '2.6',
              deterministic_approved: true,
              decision_status: 'APPROVE',
              risk_flags: [],
              reasons: [],
              ai_advisory: { source: 'AI_HUB', decision: 'APPROVE' },
            }],
          };
        }
        if (sql.includes('FROM public.signal_quality_settings')) {
          return { rows: [{ minimum_quality_score: 85, minimum_risk_reward: 2 }] };
        }
        if (sql.includes('FROM public.ai_supervisor_settings')) {
          return { rows: [{ emergency_stop: true, external_calls_enabled: false }] };
        }
        if (sql.includes('FROM public.ai_advisory_agents')) {
          return { rows: [{ enabled: false }] };
        }
        if (sql.includes('FROM public.square_signal_events sse')) {
          return { rows: [{ event_type: 'ENTRY_REACHED', metadata: { priceSource: 'BINANCE_USDM_KLINES_HIGH_LOW' } }] };
        }
        if (sql.includes('FROM public.signal_research_snapshots')) {
          return { rows: [] };
        }
        if (sql.includes('AS exists') && sql.includes('FROM public.square_post_history')) {
          return { rows: [{ exists: false }] };
        }
        if (sql.includes('SELECT MAX(created_at)')) {
          return { rows: [{ created_at: new Date(Date.now() - 60_000).toISOString() }] };
        }
        return { rows: [], rowCount: 1 };
      },
      pool() {
        return { async connect() { throw new Error('Pool should not be touched on interval deferral'); } };
      },
    },
    '/queue-repository': {
      async claimNextSquareJob() {
        return {
          id: '888',
          event_id: '999',
          signal_id: '555',
          event_type: 'ENTRY_TRIGGERED',
          settings_version: 1,
          template_version: 1,
          attempt_count: 1,
          approved_at: null,
          content: null,
          custom_content_edited: false,
          scheduled_for: new Date(Date.now() - 1000).toISOString(),
          payload: {
            publicSignalId: 'SE-888',
            signalSnapshotSource: 'public.market_signals',
            symbol: 'SOLUSDT',
            side: 'LONG',
            strategy: 'STANDARD',
            timeframe: '15m',
            entryPrice: '150.00',
            stopLoss: '145.00',
            tp1: '155.00',
            tp2: '160.00',
            tp3: '165.00',
            generatedAt: new Date().toISOString(),
            eventTimestamp: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            marketObservationOnly: true,
          },
        };
      },
    },
    '/credential-store': { async getStoredSquareCredential() { return 'unused-key'; } },
    '/templates': { renderSquareTemplate() { return 'Generated SOLUSDT post'; } },
    '/schedule': { nextSquarePublishingWindow() { return null; } },
    '/chart-data': { async fetchSignalCandles() { chartCalled = true; return []; } },
    '/charts/chart-generator': { async generateSignalChart() { chartCalled = true; return Buffer.from([]); } },
    '/square-client': {
      SquareApiError: class extends Error {},
      async publishSquarePost() { publishCalled = true; return {}; },
      async uploadSquareImage() { return {}; },
    },
    '/quota': {
      async reserveSquareQuota() { return null; },
      async finalizeSquareQuota() {},
    },
  });

  const processed = await workerMod.processOneSquareJob();
  assert.equal(processed, true);
  assert.equal(chartCalled, false, 'Interval deferral must happen before chart generation');
  assert.equal(publishCalled, false, 'Must not publish when minimum interval is active');
  assert.ok(
    queries.some((q) => q.sql.includes("status='RETRY_SCHEDULED'") && q.sql.includes('GREATEST(0, attempt_count-1)')),
    'Interval deferral must reset attempt_count without burning retries',
  );

  // Verify square-client fallback publicUrl formatting against official Square API structure
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: '000000', data: { id: '123456789' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  try {
    const clientMod = compileModule('../lib/social-automation/square-client.ts', {});
    const res = await clientMod.publishSquarePost('test-key', 'Hello Square');
    assert.equal(res.postId, '123456789');
    assert.equal(res.publicUrl, 'https://www.binance.com/square/post/123456789');
  } finally {
    globalThis.fetch = origFetch;
  }
});
