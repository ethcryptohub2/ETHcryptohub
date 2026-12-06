import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const originalLoad = Module._load;
let state;

class MockSquareApiError extends Error {
  constructor(code, status) {
    super(`Mock Square error ${code}`);
    this.code = code;
    this.status = status;
  }
}

function createState() {
  const timestamp = '2026-12-01T00:45:00.000Z';
  return {
    job: {
      id: '501',
      event_id: '601',
      signal_id: '701',
      event_type: 'TP1_HIT',
      settings_version: 1,
      template_version: 1,
      attempt_count: 1,
      approved_at: null,
      payload: {
        publicSignalId: 'SE-FIXTURE',
        signalSnapshotSource: 'public.market_signals',
        symbol: 'BTCUSDT',
        side: 'LONG',
        strategy: 'STANDARD',
        timeframe: '15m',
        entryPrice: '100.12345678',
        entryZoneLow: '99.00000000',
        entryZoneHigh: '101.00000000',
        tp1: '102.00000001',
        tp2: '104.11111111',
        tp3: '106.22222222',
        stopLoss: '98.87654321',
        generatedAt: timestamp,
        eventTimestamp: timestamp,
        expiresAt: '2026-12-01T01:00:00.000Z',
        marketObservationOnly: true,
      },
    },
    config: {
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
      chart_failure_behavior: 'HOLD_REVIEW',
      maximum_signal_age_seconds: 300,
      minimum_interval_seconds: 0,
      event_toggles: { TP1_HIT: true, TRAILING_EXIT: true },
      publishing_schedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
      templates: {},
    },
    candles: [
      { openTime: Date.parse('2026-12-01T00:00:00.000Z'), closeTime: Date.parse('2026-12-01T00:14:59.999Z'), open: 100, high: 102, low: 99, close: 101, volume: 12 },
      { openTime: Date.parse('2026-12-01T00:30:00.000Z'), closeTime: Date.parse('2026-12-01T00:44:59.999Z'), open: 102, high: 104, low: 101, close: 103, volume: 14 },
    ],
    allowSubmission: true,
    quotaAvailable: true,
    publishResult: { postId: 'mock-post', publicUrl: 'https://square.test/mock-post', unknownSubmissionOutcome: false },
    publishError: null,
    published: [],
    queries: [],
    historyQueries: [],
    quotaFinalizations: [],
    chartPayload: null,
    chartOptions: null,
    candleEventTime: null,
    settingsReadError: null,
    failNextDegradedHeartbeat: false,
    signalRecord: {
      id: '701',
      signal_key: 'sig-701',
      scanner_type: 'STANDARD',
      symbol: 'BTCUSDT',
      side: 'LONG',
      timeframe: '15m',
      status: 'TP1_HIT',
      entry_status: 'ENTERED',
      generated_at: timestamp,
      expires_at: '2099-01-01T00:00:00.000Z',
      entry_price: '100.12345678',
      initial_stop: '98.87654321',
      tp1: '102.00000001',
      tp2: '104.11111111',
      tp3: '106.22222222',
      setup_score: 92,
      quality_decision_id: '801',
      quality_score: 92,
      quality_approved: true,
    },
    qualityDecision: {
      id: '801',
      signal_key: 'sig-701',
      quality_score: 92,
      risk_reward: '4.2',
      deterministic_approved: true,
      effective_approved: true,
      shadow_mode: false,
      decision_status: 'APPROVE',
      risk_flags: [],
      reasons: [],
      components: { trend: 20, structure: 15, volume: 15, volatility: 10, btcRegime: 10, freshness: 10, riskReward: 15, setup: 5 },
      ai_advisory: { source: 'AI_HUB', decision: 'APPROVE', quality_score: 92 },
      input_snapshot: {},
    },
    sourceEvent: {
      event_type: 'TP1_HIT',
      event_price: '102.00000001',
      metadata: { priceSource: 'BINANCE_USDM_KLINES_HIGH_LOW' },
    },
    aiSupervisorSettings: { emergency_stop: true, external_calls_enabled: false },
    squareAgent: { enabled: false },
  };
}

Module._load = function loadWorkerFixture(request, parent, isMain) {
  if (request.endsWith('/lib/db') || (request === '../db' && parent?.filename?.includes('social-automation'))) {
    return {
      async query(sql, values = []) {
        state.queries.push({ sql, values });
        if (sql.includes('SELECT * FROM public.square_settings') && state.settingsReadError) {
          throw state.settingsReadError;
        }
        if (sql.includes('square_worker_heartbeats') && values[1] === 'DEGRADED' && state.failNextDegradedHeartbeat) {
          state.failNextDegradedHeartbeat = false;
          throw new Error('Mock heartbeat failure');
        }
        if (sql.includes('SELECT * FROM public.square_settings')) return { rows: [state.config], rowCount: 1 };
        if (sql.includes('FROM public.market_signals')) {
          return { rows: state.signalRecord ? [state.signalRecord] : [], rowCount: state.signalRecord ? 1 : 0 };
        }
        if (sql.includes('FROM public.signal_quality_decisions')) {
          return { rows: state.qualityDecision ? [state.qualityDecision] : [], rowCount: state.qualityDecision ? 1 : 0 };
        }
        if (sql.includes('FROM public.signal_quality_settings')) {
          return { rows: [{ minimum_quality_score: 85, minimum_risk_reward: 2 }], rowCount: 1 };
        }
        if (sql.includes('FROM public.ai_supervisor_settings')) {
          return { rows: [state.aiSupervisorSettings], rowCount: 1 };
        }
        if (sql.includes('FROM public.ai_advisory_agents')) {
          return { rows: [state.squareAgent], rowCount: 1 };
        }
        if (sql.includes('FROM public.square_signal_events sse')) {
          return { rows: state.sourceEvent ? [state.sourceEvent] : [], rowCount: state.sourceEvent ? 1 : 0 };
        }
        if (sql.includes('FROM public.signal_research_snapshots')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('AS exists') && sql.includes('FROM public.square_post_history')) {
          return { rows: [{ exists: false }], rowCount: 1 };
        }
        if (sql.includes('SELECT MAX(created_at)')) return { rows: [{ created_at: null }], rowCount: 1 };
        if (sql.includes('SET submission_started_at=NOW()')) return { rows: state.allowSubmission ? [{ id: '501' }] : [], rowCount: state.allowSubmission ? 1 : 0 };
        if (sql.includes('INSERT INTO public.square_media_assets')) return { rows: [{ id: '901' }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
      pool() {
        return {
          async connect() {
            return {
              async query(sql, values) {
                state.historyQueries.push({ sql, values });
                if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }], rowCount: 1 };
                return { rows: [], rowCount: 1 };
              },
              release() {},
            };
          },
        };
      },
    };
  }
  if (request.endsWith('/queue-repository')) {
    return { async claimNextSquareJob() { return state.job; } };
  }
  if (request.endsWith('/credential-store')) return { async getStoredSquareCredential() { return 'mock-only-key'; } };
  if (request.endsWith('/templates')) return { renderSquareTemplate() { return 'Mock fixture post text'; } };
  if (request.endsWith('/schedule')) return { nextSquarePublishingWindow() { return null; } };
  if (request.endsWith('/chart-data')) {
    return {
      async fetchSignalCandles(_symbol, _interval, _limit, atTime) {
        state.candleEventTime = atTime;
        return state.candles;
      },
    };
  }
  if (request.endsWith('/chart-generator')) {
    return {
      async generateSignalChart(payload, candles, options) {
        assert.equal(candles.length, 2);
        state.chartPayload = payload;
        state.chartOptions = options;
        return Buffer.from('mock-chart-png');
      },
    };
  }
  if (request.endsWith('/square-client')) {
    return {
      SquareApiError: MockSquareApiError,
      async uploadSquareImage() { return { uploadedUrl: 'https://media.test/mock.png' }; },
      async publishSquarePost(_credential, _text, imageUrl) {
        state.published.push({ imageUrl });
        if (state.publishError) throw state.publishError;
        return state.publishResult;
      },
    };
  }
  if (request.endsWith('/quota')) {
    return {
      async reserveSquareQuota() { return state.quotaAvailable ? '2026-12-01' : null; },
      async finalizeSquareQuota(type, outcome, date) {
        state.quotaFinalizations.push({ type, outcome, date });
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const workerPath = fileURLToPath(new URL('../workers/square-publisher-worker.ts', import.meta.url));
const workerModule = new Module(workerPath);
workerModule.filename = workerPath;
workerModule.paths = Module._nodeModulePaths(process.cwd());
workerModule._compile(ts.transpileModule(readFileSync(workerPath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, workerPath);
Module._load = originalLoad;

test('worker uses persisted chart levels and enforces publication, recovery, and event safety gates', async () => {
  state = createState();
  assert.equal(await workerModule.exports.processOneSquareJob(), true);
  assert.equal(state.published.length, 1);
  assert.equal(state.published[0].imageUrl, 'https://media.test/mock.png');
  assert.equal(state.chartPayload.entryPrice, '100.12345678');
  assert.equal(state.chartPayload.tp1, '102.00000001');
  assert.equal(state.chartPayload.tp2, '104.11111111');
  assert.equal(state.chartPayload.tp3, '106.22222222');
  assert.equal(state.chartPayload.stopLoss, '98.87654321');
  assert.equal(state.chartOptions.candleTimeframe, '15m');
  assert.equal(state.candleEventTime, Date.parse('2026-12-01T00:45:00.000Z'));
  assert.ok(state.historyQueries.some(({ sql }) => sql.includes('INSERT INTO public.square_post_history')));
  assert.ok(state.queries.some(({ sql, values }) =>
    sql.includes('INSERT INTO public.square_notification_events') && values[1] === 'PUBLISH_SUCCEEDED'));

  state = createState();
  state.allowSubmission = false;
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.ok(state.quotaFinalizations.some(({ type, outcome }) => type === 'POST' && outcome === 'RELEASE'));

  state = createState();
  state.config.emergency_stop = true;
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);

  state = createState();
  state.config.publishing_mode = 'DRY_RUN';
  state.config.master_auto_trigger = false;
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.ok(state.historyQueries.some(({ sql, values }) => sql.includes('INSERT INTO public.square_post_history') && values[4] === 'DRY_RUN'));

  state = createState();
  state.config.publishing_mode = 'MANUAL_APPROVAL';
  state.config.master_auto_trigger = false;
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.ok(state.queries.some(({ sql, values }) => sql.includes("SET status='AWAITING_APPROVAL'") && values[0] === '501'));

  state = createState();
  state.config.publishing_mode = 'MANUAL_APPROVAL';
  state.config.master_auto_trigger = false;
  state.job.approved_at = '2026-12-01T00:46:00.000Z';
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 1);

  state = createState();
  state.job.event_type = 'ENTRY_READY';
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.ok(state.queries.some(({ sql, values }) => sql.includes("SET status=$2") && values[1] === 'STALE'));

  state = createState();
  state.job.payload.fixtureLabel = 'FIXTURE ONLY';
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.equal(state.chartPayload, null);

  state = createState();
  state.job.event_type = 'TRAILING_EXIT';
  state.config.event_toggles.TRAILING_EXIT = true;
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.equal(state.queries.some(({ sql, values }) => sql.includes("SET status=$2") && values[1] === 'CANCELLED'), true);

  state = createState();
  state.publishError = new MockSquareApiError('220004', 401);
  await workerModule.exports.processOneSquareJob();
  assert.ok(state.queries.some(({ sql }) => sql.includes("SET status='FAILED'")));
  assert.ok(state.quotaFinalizations.some(({ type, outcome }) => type === 'POST' && outcome === 'RELEASE'));

  state = createState();
  state.publishError = new MockSquareApiError('220009', 429);
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 1);
  assert.ok(state.queries.some(({ sql }) => sql.includes("SET status='RETRY_SCHEDULED'")));
  assert.ok(state.quotaFinalizations.some(({ type, outcome }) => type === 'POST' && outcome === 'RELEASE'));

  state = createState();
  state.publishError = new MockSquareApiError('NETWORK_TIMEOUT', 504);
  await workerModule.exports.processOneSquareJob();
  assert.ok(state.queries.some(({ sql }) => sql.includes("SET status='UNKNOWN_SUBMISSION_OUTCOME'")));
  assert.ok(state.quotaFinalizations.some(({ type, outcome }) => type === 'POST' && outcome === 'UNKNOWN'));
  assert.ok(state.queries.some(({ sql, values }) =>
    sql.includes('square_notification_events') && values[1] === 'PUBLISH_FAILED'));

  state = createState();
  state.quotaAvailable = false;
  await workerModule.exports.processOneSquareJob();
  assert.equal(state.published.length, 0);
  assert.ok(state.queries.some(({ sql, values }) =>
    sql.includes('square_notification_events') && values[1] === 'QUOTA_EXHAUSTED'));
});

test('worker loop records a failure notification when job and heartbeat recovery both fail', async () => {
  state = createState();
  state.settingsReadError = new Error('Mock settings database failure');
  state.failNextDegradedHeartbeat = true;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 5000) throw new Error('Stop worker loop for test.');
    return originalSetTimeout(callback, 0, ...args);
  };
  try {
    await assert.rejects(workerModule.exports.runSquarePublisherWorker(), /Stop worker loop for test/);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.ok(state.queries.some(({ sql, values }) =>
    sql.includes('INSERT INTO public.square_notification_events') && values[1] === 'WORKER_FAILED'));
});
