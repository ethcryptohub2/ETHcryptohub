import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function loadTs(file, stubs = {}) {
  const filename = path.resolve(file);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  mod.require = (key) => {
    if (Object.hasOwn(stubs, key)) return stubs[key];
    if (key === '../lib/db' || key === '../db') {
      if (Object.hasOwn(stubs, '../lib/db')) return stubs['../lib/db'];
    }
    return delegate(key);
  };
  mod._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText,
    filename,
  );
  return mod.exports;
}

function createSquareWorkerHarness(overrides = {}) {
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();
  const queueRows = overrides.queueRows ?? [
    {
      id: '7001',
      event_id: '8001',
      signal_id: '9001',
      event_type: 'ENTRY_READY',
      settings_version: 13,
      template_version: 13,
      attempt_count: 1,
      approved_at: null,
      content: null,
      custom_content_edited: false,
      scheduled_for: null,
      status: 'PENDING',
      payload: {
        publicSignalId: 'SE-9001',
        signalSnapshotSource: 'public.market_signals',
        symbol: 'BTCUSDT',
        side: 'LONG',
        strategy: 'STANDARD',
        timeframe: '15m',
        entryPrice: '95000',
        entryZoneLow: '94800',
        entryZoneHigh: '95200',
        tp1: '96000',
        tp2: '97500',
        tp3: '99000',
        stopLoss: '94000',
        generatedAt: nowIso,
        eventTimestamp: nowIso,
        expiresAt: futureIso,
        marketObservationOnly: true,
      },
    },
  ];
  const settings = {
    emergency_stop: false,
    master_auto_trigger: false,
    applied_template_version: 13,
    publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
    standard_enabled: true,
    high_risk_enabled: true,
    long_enabled: true,
    short_enabled: true,
    custom_hashtags: ['#SmartExit', '#ETHcryptohub'],
    custom_hashtags_enabled: true,
    automatic_cashtags: true,
    watermark_text: 'ETHcryptohub',
    chart_attachment_enabled: true,
    arrows_enabled: true,
    chart_timeframe: '15m',
    candle_count: 80,
    image_width: 1080,
    image_height: 1080,
    chart_theme: 'light',
    chart_failure_behavior: 'TEXT_ONLY',
    maximum_signal_age_seconds: 300,
    minimum_interval_seconds: 0,
    event_toggles: { ENTRY_READY: true, ENTRY_TRIGGERED: true, TP1_HIT: true },
    publishing_schedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
    templates: {},
    ...overrides.settings,
  };
  const historyRows = [];
  const queries = [];
  let publishCalls = 0;
  let uploadCalls = 0;
  let quotaReserveCalls = 0;
  let queueCursor = 0;

  const dbStub = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      if (sql.includes('SELECT * FROM public.square_settings')) {
        return { rows: [settings], rowCount: 1 };
      }
      if (sql.includes('SELECT status,entry_status,expires_at FROM public.market_signals')) {
        return {
          rows: [{ status: 'ACTIVE', entry_status: 'OPEN', expires_at: futureIso }],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT status,expires_at FROM public.market_signals')) {
        return { rows: [{ status: 'ACTIVE', expires_at: futureIso }], rowCount: 1 };
      }
      if (sql.includes('FROM public.market_signals')) {
        return {
          rows: [{
            id: '9001',
            signal_key: 'sig-9001',
            scanner_type: 'STANDARD',
            symbol: 'BTCUSDT',
            side: 'LONG',
            timeframe: '15m',
            status: 'ACTIVE',
            entry_status: 'OPEN',
            expires_at: futureIso,
            quality_decision_id: '9002',
            quality_score: 91,
            quality_approved: true,
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM public.signal_quality_decisions')) {
        return {
          rows: [{
            id: '9002',
            signal_key: 'sig-9001',
            quality_score: 91,
            risk_reward: '3.3',
            deterministic_approved: true,
            decision_status: 'APPROVE',
            risk_flags: [],
            reasons: [],
            ai_advisory: { source: 'AI_HUB', decision: 'APPROVE' },
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM public.signal_quality_settings')) {
        return { rows: [{ minimum_quality_score: 85, minimum_risk_reward: 2 }], rowCount: 1 };
      }
      if (sql.includes('FROM public.ai_supervisor_settings')) {
        return { rows: [{ emergency_stop: true, external_calls_enabled: false }], rowCount: 1 };
      }
      if (sql.includes('FROM public.ai_advisory_agents')) {
        return { rows: [{ enabled: false }], rowCount: 1 };
      }
      if (sql.includes('AS exists') && sql.includes('FROM public.square_post_history')) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes('SELECT MAX(created_at)')) {
        return { rows: [{ created_at: null }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO public.square_media_assets')) {
        return { rows: [{ id: '401' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE public.square_post_queue')) {
        const target = queueRows.find((r) => r.id === String(values[0]));
        if (target) {
          if (sql.includes('SET status=$2')) {
            target.status = values[1];
            target.error_reason = values[2] ?? null;
          } else if (sql.includes("SET status='PENDING'")) {
            target.status = 'PENDING';
            target.error_reason = 'Auto Trigger is disabled.';
          } else if (sql.includes('SET submission_started_at=NOW()')) {
            const allowed =
              !settings.emergency_stop &&
              (settings.publishing_mode !== 'AUTOMATIC_PUBLIC_POSTING' ||
                (target.settings_version === settings.applied_template_version && settings.master_auto_trigger));
            return { rows: allowed ? [{ id: target.id }] : [], rowCount: allowed ? 1 : 0 };
          }
        }
        return { rows: [{ id: String(values[0]) }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    pool() {
      return {
        async connect() {
          return {
            async query(sql, values = []) {
              queries.push({ sql, values });
              if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
              if (sql.includes('UPDATE public.square_post_queue')) {
                const target = queueRows.find((r) => r.id === String(values[0]));
                if (target) {
                  target.status = values[1];
                  target.content = values[2];
                }
                return { rows: [], rowCount: 1 };
              }
              if (sql.includes('INSERT INTO public.square_post_history')) {
                historyRows.push({
                  queueId: values[0],
                  eventId: values[1],
                  postId: values[2],
                  publicUrl: values[3],
                  status: values[4],
                  contentSnapshot: values[5],
                  chartUrl: values[6],
                });
                return { rows: [], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            },
            release() {},
          };
        },
      };
    },
  };

  const guard = loadTs('lib/social-automation/publishing-guard.ts', {});
  const templates = loadTs('lib/social-automation/templates.ts', {
    './hashtags': loadTs('lib/social-automation/hashtags.ts', {}),
  });

  const worker = loadTs('workers/square-publisher-worker.ts', {
    '../lib/db': dbStub,
    '../lib/social-automation/signal-eligibility': loadTs('lib/social-automation/signal-eligibility.ts', {
      '../db': dbStub,
      '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
    }),
    '../lib/social-automation/cleanup': loadTs('lib/social-automation/cleanup.ts', {
      '../db': dbStub,
    }),
    '../lib/social-automation/queue-repository': {
      async claimNextSquareJob() {
        while (queueCursor < queueRows.length) {
          const next = queueRows[queueCursor++];
          if (['PENDING', 'SCHEDULED', 'RETRY_SCHEDULED'].includes(next.status)) {
            next.status = 'PROCESSING';
            return { ...next };
          }
        }
        return null;
      },
    },
    '../lib/social-automation/credential-store': {
      async getStoredSquareCredential() {
        return 'never-used-in-safe-tests';
      },
    },
    '../lib/social-automation/templates': templates,
    '../lib/social-automation/schedule': { nextSquarePublishingWindow: () => null },
    '../lib/social-automation/chart-data': {
      async fetchSignalCandles() {
        const t0 = Date.UTC(2026, 11, 4, 7, 0);
        return [
          { openTime: t0, closeTime: t0 + 899_999, open: 94500, high: 95200, low: 94200, close: 94900, volume: 120 },
          { openTime: t0 + 900_000, closeTime: t0 + 1_799_999, open: 94900, high: 95400, low: 94700, close: 95050, volume: 150 },
        ];
      },
    },
    '../lib/social-automation/charts/chart-generator': loadTs('lib/social-automation/charts/chart-generator.ts', {}),
    '../lib/social-automation/square-client': {
      SquareApiError: class extends Error {},
      async uploadSquareImage() {
        uploadCalls += 1;
        throw new Error('uploadSquareImage must not be called');
      },
      async publishSquarePost() {
        publishCalls += 1;
        throw new Error('publishSquarePost must not be called');
      },
    },
    '../lib/social-automation/quota': {
      async reserveSquareQuota() {
        quotaReserveCalls += 1;
        return '2026-12-04';
      },
      async finalizeSquareQuota() {},
    },
    '../lib/social-automation/publishing-guard': guard,
  });

  return {
    worker,
    settings,
    queueRows,
    historyRows,
    queries,
    getStats: () => ({ publishCalls, uploadCalls, quotaReserveCalls }),
  };
}

test('Square worker honors Emergency Stop ON and Master Auto Posting OFF without external publishing', async () => {
  // 1. Emergency Stop ON -> cancels job immediately
  const emergencyHarness = createSquareWorkerHarness({
    settings: { emergency_stop: true, master_auto_trigger: false, publishing_mode: 'AUTOMATIC_PUBLIC_POSTING' },
  });
  assert.equal(await emergencyHarness.worker.processOneSquareJob(), true);
  assert.equal(emergencyHarness.queueRows[0].status, 'CANCELLED');
  assert.deepEqual(emergencyHarness.getStats(), { publishCalls: 0, uploadCalls: 0, quotaReserveCalls: 0 });

  // 2. Emergency Stop OFF + Master Auto Posting OFF in AUTOMATIC_PUBLIC_POSTING -> defers as PENDING, no publish/upload/quota
  const autoOffHarness = createSquareWorkerHarness({
    settings: { emergency_stop: false, master_auto_trigger: false, publishing_mode: 'AUTOMATIC_PUBLIC_POSTING' },
  });
  assert.equal(await autoOffHarness.worker.processOneSquareJob(), true);
  assert.equal(autoOffHarness.queueRows[0].status, 'PENDING');
  assert.match(autoOffHarness.queueRows[0].error_reason, /Auto Trigger is disabled/i);
  assert.deepEqual(autoOffHarness.getStats(), { publishCalls: 0, uploadCalls: 0, quotaReserveCalls: 0 });
});

test('Square generation fence cancels stale pending backlog after Auto Posting re-enable', async () => {
  // Simulate admin re-enabling Auto Posting via /api/admin/square/auto-posting: version advances 13 -> 14
  const currentSettings = {
    master_auto_trigger: false,
    emergency_stop: false,
    publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
    applied_template_version: 13,
  };
  const autoPostingRoute = loadTs('app/api/admin/square/auto-posting/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '../../../../../lib/auth': { AuthError: class AuthError extends Error {}, requireAdmin: async () => ({ id: 1 }) },
    '../../../../../lib/http': { validCsrf: () => true },
    '../../../../../lib/db': {
      pool: () => ({
        connect: async () => ({
          async query(sql, params = []) {
            if (sql.includes('SELECT master_auto_trigger')) return { rows: [{ ...currentSettings }], rowCount: 1 };
            if (sql.includes('UPDATE public.square_settings')) {
              currentSettings.master_auto_trigger = params[0];
              currentSettings.applied_template_version += 1;
              return { rows: [{ applied_template_version: currentSettings.applied_template_version }], rowCount: 1 };
            }
            return { rows: [], rowCount: 1 };
          },
          release() {},
        }),
      }),
    },
  });

  const toggleResp = await autoPostingRoute.POST({ json: async () => ({ enabled: true }) });
  assert.equal(toggleResp.status, 200);
  assert.equal(toggleResp.body.settings.applied_template_version, 14);

  // Worker now runs with active generation 14 against an old PENDING job (settings_version=13)
  const h = createSquareWorkerHarness({
    settings: {
      emergency_stop: false,
      master_auto_trigger: currentSettings.master_auto_trigger,
      applied_template_version: currentSettings.applied_template_version,
      publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
    },
  });
  assert.equal(await h.worker.processOneSquareJob(), true);
  assert.equal(h.queueRows[0].status, 'CANCELLED');
  assert.match(h.queueRows[0].error_reason, /predates the active Auto Posting settings/i);
  assert.deepEqual(h.getStats(), { publishCalls: 0, uploadCalls: 0, quotaReserveCalls: 0 });
});

test('Square DRY_RUN processes queue + chart locally and records DRY_RUN history without external calls', async () => {
  const h = createSquareWorkerHarness({
    settings: {
      emergency_stop: false,
      master_auto_trigger: false,
      applied_template_version: 13,
      publishing_mode: 'DRY_RUN',
    },
  });
  assert.equal(await h.worker.processOneSquareJob(), true);
  assert.equal(h.queueRows[0].status, 'DRY_RUN');
  assert.equal(h.historyRows.length, 1);
  assert.equal(h.historyRows[0].status, 'DRY_RUN');
  assert.match(h.historyRows[0].contentSnapshot, /\$BTC/);
  assert.match(h.historyRows[0].contentSnapshot, /TP1: 96000/);
  assert.match(h.historyRows[0].contentSnapshot, /TP2: 97500/);
  assert.match(h.historyRows[0].contentSnapshot, /TP3: 99000/);
  assert.match(h.historyRows[0].contentSnapshot, /SL: 94000/);
  assert.match(h.historyRows[0].contentSnapshot, /#SmartExit/);
  assert.match(h.historyRows[0].contentSnapshot, /#ETHcryptohub/);
  assert.deepEqual(h.getStats(), { publishCalls: 0, uploadCalls: 0, quotaReserveCalls: 0 });
});

test('Square chart generator renders TP1/TP2/TP3/SL overlays and hashtag formatter deduplicates tags', async () => {
  const chartMod = loadTs('lib/social-automation/charts/chart-generator.ts', {});
  const templates = loadTs('lib/social-automation/templates.ts', {
    './hashtags': loadTs('lib/social-automation/hashtags.ts', {}),
  });

  const payload = {
    publicSignalId: 'SE-TEST-42',
    symbol: 'ETHUSDT',
    side: 'SHORT',
    strategy: 'HIGH_RISK',
    timeframe: '15m',
    entryPrice: '3200',
    entryZoneLow: '3190',
    entryZoneHigh: '3210',
    tp1: '3120',
    tp2: '3050',
    tp3: '2950',
    stopLoss: '3260',
    achievedTargets: ['TP1_HIT'],
    generatedAt: '2026-12-04T07:00:00.000Z',
    eventTimestamp: '2026-12-04T07:15:00.000Z',
    expiresAt: '2026-12-04T09:00:00.000Z',
    marketObservationOnly: true,
    executionConfirmed: false,
  };
  const candles = [
    { openTime: Date.UTC(2026, 11, 4, 6, 45), closeTime: Date.UTC(2026, 11, 4, 7, 0) - 1, open: 3180, high: 3220, low: 3170, close: 3205, volume: 100 },
    { openTime: Date.UTC(2026, 11, 4, 7, 0), closeTime: Date.UTC(2026, 11, 4, 7, 15) - 1, open: 3205, high: 3215, low: 3115, close: 3120, volume: 210 },
  ];

  const svg = chartMod.createSignalChartSvg(payload, candles, { theme: 'light', watermarkText: 'ETHcryptohub' });
  assert.match(svg, /ENTRY 3200/);
  assert.match(svg, /SL 3260/);
  assert.match(svg, /TP1 ✓ 3120/);
  assert.match(svg, /TP2 3050/);
  assert.match(svg, /TP3 2950/);
  assert.match(svg, /SNAPSHOT/);

  const png = await chartMod.generateSignalChart(payload, candles, { width: 1080, height: 1080 });
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

  const rendered = templates.renderSquareTemplate(
    payload,
    'ENTRY_READY',
    ['#SmartExit', '#CryptoSignals', '#invalid tag!', '#CryptoSignals'],
    true,
    {
      strategyHashtags: { HIGH_RISK: ['#ScalpWatch'] },
      eventHashtags: { ENTRY_READY: ['#EntryWatch', '#SmartExit'] },
    },
  );
  const tagLine = rendered.split('\n').at(-1);
  assert.equal(tagLine, '#SmartExit #CryptoSignals #ScalpWatch #EntryWatch #ETHcryptohub $ETH');
});

test('24h retention cleanup migration deletes unpublished backlog while preserving published history', () => {
  const sql = fs.readFileSync(
    path.resolve('supabase/migrations/202612020003_24h_data_retention_cleanup.sql'),
    'utf8',
  );
  assert.match(sql, /DELETE FROM public\.square_post_history/);
  assert.match(sql, /WHERE status NOT IN \('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME'\)/);
  assert.match(sql, /DELETE FROM public\.square_post_queue/);
  assert.match(sql, /q\.status NOT IN \('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME'\)/);
  assert.match(sql, /AND h\.status IN \('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME'\)/);
  assert.match(sql, /cron\.schedule\(\s*'smartexit_24h_data_retention_cleanup',\s*'\*\/15 \* \* \* \*'/);
});

test('Manual publish claimJobById enforces signal_quality_allows and worker loop catches boot heartbeat errors', async () => {
  const workerSrc = fs.readFileSync(path.resolve('workers/square-publisher-worker.ts'), 'utf8');
  assert.match(workerSrc, /public\.signal_quality_allows\(e\.signal_id\) AS quality_allowed/);
  assert.match(workerSrc, /Signal quality gate blocked manual publishing\./);
  assert.match(workerSrc, /let lastHeartbeat = 0;\s*while \(true\) \{\s*try \{\s*if \(lastHeartbeat === 0/);

  const customHarness = createSquareWorkerHarness({
    settings: { publishing_mode: 'MANUAL_APPROVAL', emergency_stop: false, master_auto_trigger: false },
  });
  const blockedClientRes = await (async () => {
    const mod = loadTs('workers/square-publisher-worker.ts', {
      '../lib/db': {
        async query() { return { rows: [] }; },
        pool() {
          return {
            async connect() {
              return {
                async query(sql) {
                  if (sql.includes('signal_quality_allows')) {
                    return { rows: [{ status: 'AWAITING_APPROVAL', quality_allowed: false }] };
                  }
                  return { rows: [] };
                },
                release() {},
              };
            },
          };
        },
      },
      '../lib/social-automation/queue-repository': { async claimNextSquareJob() { return null; } },
      '../lib/social-automation/credential-store': { async getStoredSquareCredential() { return null; } },
      '../lib/social-automation/templates': loadTs('lib/social-automation/templates.ts', { './hashtags': loadTs('lib/social-automation/hashtags.ts', {}) }),
      '../lib/social-automation/schedule': { nextSquarePublishingWindow: () => null },
      '../lib/social-automation/chart-data': { async fetchSignalCandles() { return []; } },
      '../lib/social-automation/charts/chart-generator': loadTs('lib/social-automation/charts/chart-generator.ts', {}),
      '../lib/social-automation/square-client': { SquareApiError: class extends Error {}, async uploadSquareImage() {}, async publishSquarePost() {} },
      '../lib/social-automation/quota': { async reserveSquareQuota() { return '2026-12-04'; }, async finalizeSquareQuota() {} },
      '../lib/social-automation/publishing-guard': loadTs('lib/social-automation/publishing-guard.ts', {}),
    });
    return mod.executeSquareJobById('701', '2');
  })();
  assert.equal(blockedClientRes.ok, false);
  assert.equal(blockedClientRes.httpStatus, 409);
  assert.equal(blockedClientRes.errorReason, 'Signal quality gate blocked manual publishing.');
  assert.equal(customHarness.getStats().publishCalls, 0);
});
