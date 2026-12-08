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
    if ((key === '../db' || key === '../lib/db') && Object.hasOwn(stubs, 'DB')) {
      return stubs.DB;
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

function createWorkerHarness({
  jobOverrides = {},
  signalOverrides = {},
  decisionOverrides = {},
  settingsOverrides = {},
  existingTriggeredQueued = false,
  lastPostSecondsAgo = 60,
} = {}) {
  const now = Date.now();
  const futureIso = new Date(now + 30 * 60_000).toISOString();
  const job = {
    id: '19833',
    event_id: '29833',
    signal_id: '9833',
    event_type: 'ENTRY_READY',
    settings_version: 1,
    template_version: 1,
    attempt_count: 1,
    approved_at: null,
    content: null,
    custom_content_edited: false,
    scheduled_for: null,
    status: 'PENDING',
    payload: {
      publicSignalId: 'SE-19833',
      signalSnapshotSource: 'public.market_signals',
      symbol: 'ETHUSDT',
      side: 'LONG',
      strategy: 'STANDARD',
      timeframe: '15m',
      entryPrice: '3200.50',
      entryZoneLow: '3195.00',
      entryZoneHigh: '3205.00',
      tp1: '3250.00',
      tp2: '3300.00',
      tp3: '3360.00',
      stopLoss: '3160.00',
      tickSize: '0.01',
      pricePrecision: 2,
      generatedAt: new Date(now - 180_000).toISOString(),
      eventTimestamp: new Date(now - 5_000).toISOString(),
      expiresAt: futureIso,
      marketObservationOnly: true,
    },
    ...jobOverrides,
  };

  const signal = {
    id: '9833',
    signal_key: 'sig-19833',
    scanner_type: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    status: 'ACTIVE',
    entry_status: 'OPEN',
    expires_at: futureIso,
    entry_price: '3200.50',
    initial_stop: '3160.00',
    tp1: '3250.00',
    tp2: '3300.00',
    tp3: '3360.00',
    quality_decision_id: '99833',
    quality_score: 91,
    quality_approved: true,
    ...signalOverrides,
  };

  const decision = {
    id: '99833',
    signal_key: 'sig-19833',
    quality_score: 91,
    risk_reward: '3.9',
    deterministic_approved: true,
    decision_status: 'APPROVE',
    risk_flags: [],
    reasons: [],
    ai_advisory: { source: 'AI_HUB', decision: 'APPROVE' },
    ...decisionOverrides,
  };

  const settings = {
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
    chart_attachment_enabled: false,
    arrows_enabled: true,
    chart_timeframe: '15m',
    candle_count: 80,
    image_width: 1080,
    image_height: 1080,
    chart_theme: 'dark',
    chart_failure_behavior: 'TEXT_ONLY',
    maximum_signal_age_seconds: 300,
    minimum_interval_seconds: 1800,
    event_toggles: { ENTRY_READY: true, ENTRY_TRIGGERED: true, TP1_HIT: true },
    publishing_schedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
    templates: {},
    ...settingsOverrides,
  };

  const publishedPosts = [];
  const queueUpdates = [];
  let claimed = false;

  const dbStub = {
    async query(sql, values = []) {
      if (sql.includes('SELECT * FROM public.square_settings')) {
        return { rows: [settings], rowCount: 1 };
      }
      if (sql.includes('SELECT status,entry_status,expires_at FROM public.market_signals')) {
        return {
          rows: [{ status: signal.status, entry_status: signal.entry_status, expires_at: signal.expires_at }],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT status,expires_at FROM public.market_signals')) {
        return { rows: [{ status: signal.status, expires_at: signal.expires_at }], rowCount: 1 };
      }
      if (sql.includes("e2.event_type = 'ENTRY_TRIGGERED'")) {
        return { rows: existingTriggeredQueued ? [{ id: '19834' }] : [], rowCount: existingTriggeredQueued ? 1 : 0 };
      }
      if (sql.includes('FROM public.market_signals')) {
        return { rows: [signal], rowCount: 1 };
      }
      if (sql.includes('FROM public.signal_quality_decisions')) {
        return { rows: [decision], rowCount: 1 };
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
      if (sql.includes('FROM public.square_signal_events sse')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM public.signal_events')) {
        return {
          rows: [{
            event_type: 'ENTRY_TRIGGERED',
            event_price: '3200.50',
            metadata: { priceSource: 'BINANCE_USDM_KLINES_HIGH_LOW' },
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM public.signal_research_snapshots')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('AS exists') && sql.includes('FROM public.square_post_history')) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes('SELECT MAX(created_at)')) {
        return {
          rows: [{ created_at: new Date(Date.now() - lastPostSecondsAgo * 1000).toISOString() }],
          rowCount: 1,
        };
      }
      if (sql.includes('UPDATE public.square_post_queue')) {
        if (sql.includes('SET submission_started_at=NOW()')) {
          return { rows: [{ id: job.id }], rowCount: 1 };
        }
        queueUpdates.push({ sql, values });
        if (sql.includes('SET status=$2')) {
          job.status = values[1];
          job.error_reason = values[2] ?? null;
        }
        return { rows: [{ id: job.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    pool() {
      return {
        async connect() {
          return {
            async query(sql, values = []) {
              if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
              if (sql.includes('UPDATE public.square_post_queue')) {
                job.status = values[1];
                job.content = values[2];
                return { rows: [], rowCount: 1 };
              }
              if (sql.includes('INSERT INTO public.square_post_history')) {
                publishedPosts.push({ status: values[4], content: values[5], postId: values[2] });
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

  const templates = loadTs('lib/social-automation/templates.ts', {
    './hashtags': loadTs('lib/social-automation/hashtags.ts', {}),
    './symbol-precision': loadTs('lib/social-automation/symbol-precision.ts', {
      '../binance-rate-limit': { binanceRateLimiter: { setCached() {} }, fetchBinanceRest: async () => ({}) },
    }),
  });
  const instantPublish = loadTs('lib/social-automation/instant-publish.ts', { DB: dbStub });

  const worker = loadTs('workers/square-publisher-worker.ts', {
    DB: dbStub,
    '../lib/social-automation/instant-publish': instantPublish,
    '../lib/social-automation/signal-eligibility': loadTs('lib/social-automation/signal-eligibility.ts', {
      DB: dbStub,
      '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
    }),
    '../lib/social-automation/cleanup': { async cleanupExpiredUnpublishedDrafts() {} },
    '../lib/social-automation/queue-repository': {
      async claimNextSquareJob() {
        if (claimed) return null;
        claimed = true;
        job.status = 'PROCESSING';
        return { ...job };
      },
    },
    '../lib/social-automation/credential-store': { async getStoredSquareCredential() { return 'test-key'; } },
    '../lib/social-automation/templates': templates,
    '../lib/social-automation/schedule': { nextSquarePublishingWindow: () => null },
    '../lib/social-automation/chart-data': { async fetchSignalCandles() { return []; } },
    '../lib/social-automation/charts/chart-generator': { async generateSignalChart() { return Buffer.from([]); } },
    '../lib/social-automation/square-client': {
      SquareApiError: class extends Error {},
      async uploadSquareImage() { return { uploadedUrl: 'https://example.com/chart.png' }; },
      async publishSquarePost(_key, text) {
        return { postId: '999001', publicUrl: 'https://www.binance.com/square/post/999001', unknownSubmissionOutcome: false, text };
      },
    },
    '../lib/social-automation/quota': {
      async reserveSquareQuota() { return '2026-12-08'; },
      async finalizeSquareQuota() {},
    },
    '../lib/social-automation/publishing-guard': loadTs('lib/social-automation/publishing-guard.ts', {}),
    '../lib/social-automation/symbol-precision': { async resolveSymbolPrecision() { return null; } },
  });

  return { worker, instantPublish, job, publishedPosts, queueUpdates };
}

test('Fresh AI-approved ENTRY_READY bypasses 30m minimum_interval_seconds and publishes immediately with clean wording and tickSize precision', async () => {
  const h = createWorkerHarness({ lastPostSecondsAgo: 15 });
  assert.equal(await h.worker.processOneSquareJob(), true);
  assert.equal(h.job.status, 'PUBLISHED');
  assert.equal(h.publishedPosts.length, 1);
  const text = h.publishedPosts[0].content;
  assert.match(text, /\$ETH LONG/);
  assert.match(text, /Entry: 3200\.5/);
  assert.match(text, /Automated market analysis\. Manage your own risk\./);
  assert.doesNotMatch(text, /DEMO \/ Testing|Demo Mode|Testing Mode/i);
});

test('ENTRY_READY race when price already entered (status=ACTIVE, entry_status=ENTERED) publishes truthful ENTRY_TRIGGERED instead of STALE', async () => {
  const h = createWorkerHarness({
    signalOverrides: { status: 'ACTIVE', entry_status: 'ENTERED' },
    jobOverrides: {
      payload: {
        publicSignalId: 'SE-19833',
        signalSnapshotSource: 'public.market_signals',
        symbol: 'ETHUSDT',
        side: 'LONG',
        strategy: 'STANDARD',
        timeframe: '15m',
        entryPrice: '3200.50',
        entryZoneLow: '3195.00',
        entryZoneHigh: '3205.00',
        tp1: '3250.00',
        tp2: '3300.00',
        tp3: '3360.00',
        stopLoss: '3160.00',
        tickSize: '0.01',
        pricePrecision: 2,
        generatedAt: new Date(Date.now() - 360_000).toISOString(), // 6m old, > 300s ENTRY_READY age
        eventTimestamp: new Date(Date.now() - 5_000).toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        marketObservationOnly: true,
      },
    },
  });
  assert.equal(await h.worker.processOneSquareJob(), true);
  assert.equal(h.job.status, 'PUBLISHED');
  assert.equal(h.publishedPosts.length, 1);
  assert.match(h.publishedPosts[0].content, /ENTRY ZONE OBSERVED/);
  assert.match(h.publishedPosts[0].content, /BINANCE_USDM_KLINES_HIGH_LOW/);
});

test('ENTRY_READY yields as STALE superseded when ENTRY_TRIGGERED is already queued for the same signal', async () => {
  const h = createWorkerHarness({
    signalOverrides: { status: 'ACTIVE', entry_status: 'ENTERED' },
    existingTriggeredQueued: true,
  });
  assert.equal(await h.worker.processOneSquareJob(), true);
  assert.equal(h.job.status, 'STALE');
  assert.match(h.job.error_reason, /Superseded by ENTRY_TRIGGERED/);
  assert.equal(h.publishedPosts.length, 0);
});

test('ENTRY_READY and ENTRY_TRIGGERED are blocked when TP1_HIT, STOP_LOSS_HIT, or EXPIRED', async () => {
  for (const status of ['TP1_HIT', 'STOP_LOSS_HIT', 'EXPIRED']) {
    const hReady = createWorkerHarness({ signalOverrides: { status, entry_status: 'ENTERED' } });
    assert.equal(await hReady.worker.processOneSquareJob(), true);
    assert.equal(hReady.job.status, 'STALE');
    assert.equal(hReady.publishedPosts.length, 0);

    const hTrig = createWorkerHarness({
      jobOverrides: { event_type: 'ENTRY_TRIGGERED' },
      signalOverrides: { status, entry_status: 'ENTERED' },
    });
    assert.equal(await hTrig.worker.processOneSquareJob(), true);
    assert.equal(hTrig.job.status, 'STALE');
    assert.equal(hTrig.publishedPosts.length, 0);
  }
});

test('Only AI-APPROVE signals can publish to Square; WAIT, REJECT, UNVERIFIED, SKIPPED are blocked even if aiAssistedPublishingEnabled=false', () => {
  const eligibilityMod = loadTs('lib/social-automation/signal-eligibility.ts', {
    DB: { async query() { return { rows: [], rowCount: 0 }; } },
    '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
  });
  const now = Date.now();
  const baseInput = {
    eventType: 'ENTRY_READY',
    payload: {
      publicSignalId: 'SE-AI-1',
      signalSnapshotSource: 'public.market_signals',
      symbol: 'BTCUSDT',
      side: 'LONG',
      strategy: 'STANDARD',
      timeframe: '15m',
      entryPrice: '100',
      entryZoneLow: '99.5',
      entryZoneHigh: '100.5',
      tp1: '101.5',
      tp2: '103',
      tp3: '105',
      stopLoss: '98.5',
      generatedAt: new Date(now - 10_000).toISOString(),
      expiresAt: new Date(now + 1_800_000).toISOString(),
      marketObservationOnly: true,
    },
    nowMs: now,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal: {
      id: '101',
      status: 'ACTIVE',
      entry_status: 'OPEN',
      expires_at: new Date(now + 1_800_000).toISOString(),
      quality_score: 92,
      quality_approved: true,
    },
  };

  for (const advisory of [
    { source: 'AI_HUB', decision: 'WAIT' },
    { source: 'AI_HUB', decision: 'REJECT' },
    { status: 'SKIPPED' },
    {},
    null,
  ]) {
    const res = eligibilityMod.evaluateSignalPublishingEligibility({
      ...baseInput,
      decision: {
        quality_score: 92,
        risk_reward: '2.85',
        deterministic_approved: true,
        decision_status: 'APPROVE',
        ai_advisory: advisory,
      },
    });
    assert.equal(res.eligible, false, `Expected ${JSON.stringify(advisory)} to be blocked`);
  }
});

test('triggerImmediateSquarePublishForSignals is non-blocking and wakes the worker immediately', async () => {
  let updatedSignalIds = null;
  let woken = false;
  const globalState = globalThis;
  globalState.__smartexitSquareWorkerWake = () => { woken = true; };

  const instantMod = loadTs('lib/social-automation/instant-publish.ts', {
    DB: {
      async query(sql, values) {
        if (sql.includes('UPDATE public.square_post_queue')) {
          updatedSignalIds = values[0];
        }
        return { rows: [], rowCount: 1 };
      },
    },
  });

  instantMod.triggerImmediateSquarePublishForSignals(['19833', 19834, 'invalid']);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(updatedSignalIds, ['19833', '19834']);
  assert.equal(woken, true);
  delete globalState.__smartexitSquareWorkerWake;
  delete globalState.__smartexitSquareWorkerWakeRequested;
});
