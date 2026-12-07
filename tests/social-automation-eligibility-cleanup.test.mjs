import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createSignalChartSvg } from '../lib/social-automation/charts/chart-generator.ts';
import { renderSquareTemplate } from '../lib/social-automation/templates.ts';
import { publishSquarePost, SquareApiError } from '../lib/social-automation/square-client.ts';

function compileTs(file, stubs = {}) {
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

const eligibilityMod = compileTs('lib/social-automation/signal-eligibility.ts', {
  DB: { async query() { return { rows: [], rowCount: 0 }; } },
  '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
});

function basePayload(overrides = {}) {
  const now = Date.now();
  return {
    publicSignalId: 'SE-ELIG-1',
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
    generatedAt: new Date(now - 30_000).toISOString(),
    expiresAt: new Date(now + 1_800_000).toISOString(),
    eventTimestamp: new Date(now - 5_000).toISOString(),
    marketObservationOnly: true,
    ...overrides,
  };
}

function baseSignal(overrides = {}) {
  const now = Date.now();
  return {
    id: '101',
    signal_key: 'sig-101',
    scanner_type: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'LONG',
    timeframe: '15m',
    status: 'ACTIVE',
    entry_status: 'OPEN',
    generated_at: new Date(now - 30_000).toISOString(),
    expires_at: new Date(now + 1_800_000).toISOString(),
    entry_price: '100',
    initial_stop: '98.5',
    tp1: '101.5',
    tp2: '103',
    tp3: '105',
    setup_score: 92,
    quality_decision_id: '201',
    quality_score: 92,
    quality_approved: true,
    ...overrides,
  };
}

function baseDecision(overrides = {}) {
  return {
    id: '201',
    signal_key: 'sig-101',
    quality_score: 92,
    risk_reward: '2.85',
    deterministic_approved: true,
    effective_approved: true,
    shadow_mode: false,
    decision_status: 'APPROVE',
    risk_flags: [],
    reasons: [],
    ai_advisory: { source: 'AI_HUB', decision: 'APPROVE', quality_score: 90, evidence: ['SuperTrend BULLISH; ADX 26.4'] },
    input_snapshot: {
      candidate: {
        indicators: { rsi14: 57.4, adx14: 26.4, rollingVwap20: 99.6 },
        ema: { direction: 'BULLISH' },
        supertrend: { direction: 'BULLISH' },
        supportResistance: { support: 97.5, resistance: 106.5 },
        relativeVolume: 1.9,
        quoteVolume24h: 120_000_000,
      },
    },
    ...overrides,
  };
}

test('Signal Quality eligibility approves deterministic + AI APPROVE signals and rejects WAIT, REJECT, stale, expired, duplicate, incomplete, and low R:R', () => {
  const nowMs = Date.now();
  const payload = basePayload();
  const signal = baseSignal();
  const decision = baseDecision();

  const ok = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: true,
    signal,
    decision,
  });
  assert.equal(ok.eligible, true);
  assert.equal(ok.qualityScore, 92);
  assert.equal(ok.decisionStatus, 'APPROVE');
  assert.equal(ok.aiVerdict, 'APPROVE');
  assert.match(ok.technicalSummary ?? '', /SuperTrend BULLISH/);
  assert.equal(ok.technicalIndicators?.rsi, 57.4);

  // Reject WAIT even if shadow_mode effective_approved=true
  const waitRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal,
    decision: baseDecision({ decision_status: 'WAIT', deterministic_approved: false, effective_approved: true, shadow_mode: true }),
  });
  assert.equal(waitRes.eligible, false);
  assert.ok(waitRes.reasons.includes('SIGNAL_VERDICT_WAIT'));
  assert.ok(waitRes.reasons.includes('DETERMINISTIC_QUALIFICATION_FAILED'));

  // Reject REJECT
  const rejectRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal,
    decision: baseDecision({ decision_status: 'REJECT', deterministic_approved: false }),
  });
  assert.equal(rejectRes.eligible, false);
  assert.ok(rejectRes.reasons.includes('SIGNAL_VERDICT_REJECT'));

  // Reject missing AI APPROVE when AI-assisted publishing is enabled
  for (const badAi of [
    { source: 'AI_HUB', decision: 'WAIT' },
    { source: 'AI_HUB', decision: 'REJECT' },
    { source: 'AI_HUB_GATE', status: 'WAIT', reason: 'AI_HUB_TIMEOUT' },
    { status: 'SKIPPED' },
    {},
  ]) {
    const aiBlocked = eligibilityMod.evaluateSignalPublishingEligibility({
      eventType: 'ENTRY_READY',
      payload,
      nowMs,
      maximumSignalAgeSeconds: 300,
      aiAssistedPublishingEnabled: true,
      signal,
      decision: baseDecision({ ai_advisory: badAi }),
    });
    assert.equal(aiBlocked.eligible, false, `Expected AI advisory ${JSON.stringify(badAi)} to be blocked`);
  }

  // Reject explicit AI WAIT/REJECT verdicts even when AI-assisted publishing is disabled
  for (const verdict of ['WAIT', 'REJECT']) {
    const blocked = eligibilityMod.evaluateSignalPublishingEligibility({
      eventType: 'ENTRY_READY',
      payload,
      nowMs,
      maximumSignalAgeSeconds: 300,
      aiAssistedPublishingEnabled: false,
      signal,
      decision: baseDecision({ ai_advisory: { source: 'AI_HUB', decision: verdict } }),
    });
    assert.equal(blocked.eligible, false);
    assert.ok(blocked.reasons.includes(`AI_VERDICT_${verdict}`));
  }

  // Reject stale signal
  const staleRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload: basePayload({ generatedAt: new Date(nowMs - 600_000).toISOString() }),
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal,
    decision,
  });
  assert.equal(staleRes.eligible, false);
  assert.equal(staleRes.nextStatus, 'STALE');
  assert.ok(staleRes.reasons.includes('STALE_OR_EXPIRED_SIGNAL'));

  // Reject expired signal
  const expiredRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload: basePayload({ expiresAt: new Date(nowMs - 1000).toISOString() }),
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal: baseSignal({ expires_at: new Date(nowMs - 1000).toISOString() }),
    decision,
  });
  assert.equal(expiredRes.eligible, false);
  assert.equal(expiredRes.nextStatus, 'STALE');

  // Reject duplicate signal
  const dupRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal,
    decision,
    alreadyPublishedDuplicate: true,
  });
  assert.equal(dupRes.eligible, false);
  assert.ok(dupRes.reasons.includes('DUPLICATE_SIGNAL_EVENT_ALREADY_PUBLISHED'));

  // Reject incomplete levels & low risk/reward
  const incompleteRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload: basePayload({ tp3: null }),
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal: baseSignal({ tp3: null }),
    decision,
  });
  assert.equal(incompleteRes.eligible, false);
  assert.ok(incompleteRes.reasons.includes('INCOMPLETE_SIGNAL_LEVELS'));

  const lowRrRes = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'ENTRY_READY',
    payload: basePayload({ entryPrice: '100', stopLoss: '98', tp1: '101.6', tp2: '102', tp3: '102.5' }),
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal,
    decision: baseDecision({ risk_reward: '1.2' }),
  });
  assert.equal(lowRrRes.eligible, false);
  assert.ok(lowRrRes.reasons.includes('NET_RISK_REWARD_BELOW_MINIMUM'));

  // TP1_HIT milestone requires genuine exchange evidence & consistent signal status
  const unverifiedMilestone = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'TP1_HIT',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal: baseSignal({ status: 'TP1_HIT', entry_status: 'ENTERED' }),
    decision,
    sourceEvent: { event_type: 'TP1_HIT', metadata: { priceSource: 'UNKNOWN' } },
    requirePersistedExchangeEvidence: true,
  });
  assert.equal(unverifiedMilestone.eligible, false);
  assert.ok(unverifiedMilestone.reasons.includes('UNVERIFIED_EXCHANGE_MILESTONE_EVIDENCE'));

  const missingSourceMilestone = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'TP1_HIT',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal: baseSignal({ status: 'TP1_HIT', entry_status: 'ENTERED' }),
    decision,
    sourceEvent: null,
    requirePersistedExchangeEvidence: true,
  });
  assert.equal(missingSourceMilestone.eligible, false);
  assert.ok(missingSourceMilestone.reasons.includes('UNVERIFIED_EXCHANGE_MILESTONE_EVIDENCE'));

  const verifiedMilestone = eligibilityMod.evaluateSignalPublishingEligibility({
    eventType: 'TP1_HIT',
    payload,
    nowMs,
    maximumSignalAgeSeconds: 300,
    aiAssistedPublishingEnabled: false,
    signal: baseSignal({ status: 'TP1_HIT', entry_status: 'ENTERED' }),
    decision,
    sourceEvent: { event_type: 'TP1_HIT', event_price: '101.5', metadata: { priceSource: 'BINANCE_USDM_KLINES_HIGH_LOW' } },
    requirePersistedExchangeEvidence: true,
  });
  assert.equal(verifiedMilestone.eligible, true);
  assert.equal(verifiedMilestone.exchangeEvidenceSource, 'BINANCE_USDM_KLINES_HIGH_LOW');
});

test('Post templates and charts include pair, direction, Entry/SL/TP1-3, quality score, R:R, technical analysis, and exchange evidence without public Demo/Testing labels', () => {
  const payload = eligibilityMod.enrichPayloadWithEligibility(
    basePayload(),
    eligibilityMod.evaluateSignalPublishingEligibility({
      eventType: 'TP1_HIT',
      payload: basePayload(),
      maximumSignalAgeSeconds: 300,
      aiAssistedPublishingEnabled: true,
      signal: baseSignal({ status: 'TP1_HIT', entry_status: 'ENTERED' }),
      decision: baseDecision(),
      sourceEvent: { event_type: 'TP1_HIT', event_price: '101.5', metadata: { priceSource: 'BINANCE_USDM_KLINES_HIGH_LOW' } },
      requirePersistedExchangeEvidence: true,
    }),
  );

  // Internal eligibility payload may retain demoMode/environmentLabel for admin/backend reporting,
  // but public Square post text and chart SVG must never expose Demo/Testing labels.
  assert.equal(payload.environmentLabel, 'DEMO / Testing');

  const post = renderSquareTemplate(payload, 'TP1_HIT', ['#SmartExit'], true);
  assert.match(post, /Pair: BTCUSDT \(BULLISH\)/);
  assert.match(post, /Automated market analysis\. Manage your own risk\./);
  assert.doesNotMatch(post, /DEMO\s*\/\s*Testing|Demo\/testing|Demo Mode|Testing Mode/i);
  assert.match(post, /Entry: 100/);
  assert.match(post, /TP1: 101\.5 ✓/);
  assert.match(post, /TP2: 103/);
  assert.match(post, /TP3: 105/);
  assert.match(post, /SL: 98\.5/);
  assert.match(post, /Quality Score: 92\/100/);
  assert.match(post, /R:R: 1:2\.85/);
  assert.match(post, /Technical Evidence: SuperTrend BULLISH \| EMA BULLISH \| RSI\(14\) 57\.4/);
  assert.match(post, /Exchange Evidence: BINANCE_USDM_KLINES_HIGH_LOW/);
  assert.doesNotMatch(post, /Current:|realized trading profit/i);

  const candles = [
    { openTime: Date.UTC(2026, 11, 5, 0, 0), closeTime: Date.UTC(2026, 11, 5, 0, 14), open: 99, high: 100.5, low: 98, close: 100, volume: 100 },
    { openTime: Date.UTC(2026, 11, 5, 0, 15), closeTime: Date.UTC(2026, 11, 5, 0, 29), open: 100, high: 102, low: 99.5, close: 101.5, volume: 140 },
  ];
  const svg = createSignalChartSvg(payload, candles);
  assert.match(svg, /LONG \(BULLISH\)/);
  assert.doesNotMatch(svg, /DEMO\s*\/\s*Testing|Demo\/testing|Demo Mode|Testing Mode/i);
  assert.match(svg, /Quality 92\/100/);
  assert.match(svg, /R:R 1:2\.85/);
  assert.match(svg, /SUP 97\.5/);
  assert.match(svg, /Market snapshot · Direction arrow is illustrative, not a forecast or guarantee/);
});

test('Manual publish blocks ineligible WAIT signals and respects HTTP 429 Retry-After backoff', async () => {
  const queries = [];
  let publishCalled = false;
  let quotaOutcome = null;
  let decisionStatus = 'WAIT';
  let deterministicApproved = false;
  let publishErr = null;

  const dbStub = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      if (sql.includes('SELECT * FROM public.square_settings')) {
        return {
          rows: [{
            emergency_stop: false,
            master_auto_trigger: false,
            applied_template_version: 1,
            publishing_mode: 'MANUAL_APPROVAL',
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
            event_toggles: { ENTRY_READY: true },
            publishing_schedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
            templates: {},
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM public.market_signals')) {
        return { rows: [baseSignal()], rowCount: 1 };
      }
      if (sql.includes('FROM public.signal_quality_decisions')) {
        return { rows: [baseDecision({ decision_status: decisionStatus, deterministic_approved: deterministicApproved })], rowCount: 1 };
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
      if (sql.includes('SET submission_started_at=NOW()')) {
        return { rows: [{ id: '900' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    pool() {
      return {
        async connect() {
          return {
            async query(sql) {
              if (sql.includes('public.signal_quality_allows')) {
                return { rows: [{ status: 'AWAITING_APPROVAL', quality_allowed: true }], rowCount: 1 };
              }
              if (sql.includes('FROM public.square_post_queue q')) {
                return {
                  rows: [{
                    id: '900',
                    event_id: '901',
                    signal_id: '101',
                    event_type: 'ENTRY_READY',
                    settings_version: 1,
                    template_version: 1,
                    attempt_count: 1,
                    approved_at: new Date().toISOString(),
                    content: null,
                    custom_content_edited: false,
                    scheduled_for: null,
                    payload: basePayload(),
                  }],
                  rowCount: 1,
                };
              }
              return { rows: [], rowCount: 1 };
            },
            release() {},
          };
        },
      };
    },
  };

  const workerMod = compileTs('workers/square-publisher-worker.ts', {
    DB: dbStub,
    '../lib/social-automation/signal-eligibility': compileTs('lib/social-automation/signal-eligibility.ts', {
      DB: dbStub,
      '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
    }),
    '../lib/social-automation/cleanup': compileTs('lib/social-automation/cleanup.ts', { DB: dbStub }),
    '../lib/social-automation/queue-repository': { async claimNextSquareJob() { return null; } },
    '../lib/social-automation/credential-store': { async getStoredSquareCredential() { return 'mock-key'; } },
    '../lib/social-automation/templates': compileTs('lib/social-automation/templates.ts', {
      './hashtags': compileTs('lib/social-automation/hashtags.ts', {}),
    }),
    '../lib/social-automation/schedule': { nextSquarePublishingWindow: () => null },
    '../lib/social-automation/chart-data': { async fetchSignalCandles() { return []; } },
    '../lib/social-automation/charts/chart-generator': compileTs('lib/social-automation/charts/chart-generator.ts', {}),
    '../lib/social-automation/square-client': {
      SquareApiError,
      async uploadSquareImage() { return { uploadedUrl: '' }; },
      async publishSquarePost() {
        publishCalled = true;
        if (publishErr) throw publishErr;
        return { postId: '1', publicUrl: 'https://square.test/1', unknownSubmissionOutcome: false };
      },
    },
    '../lib/social-automation/quota': {
      async reserveSquareQuota() { return '2026-12-06'; },
      async finalizeSquareQuota(_kind, outcome) { quotaOutcome = outcome; },
    },
    '../lib/social-automation/publishing-guard': compileTs('lib/social-automation/publishing-guard.ts', {}),
  });

  // 1. WAIT signal is blocked cleanly without publishing
  const blocked = await workerMod.executeSquareJobById('900', 'admin-1');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.httpStatus, 409);
  assert.equal(publishCalled, false);

  // 2. Approved signal hitting 429 rate-limit schedules retry with Retry-After >= 120s and releases quota
  decisionStatus = 'APPROVE';
  deterministicApproved = true;
  publishErr = new SquareApiError('220009', 429, 120);
  const rateLimited = await workerMod.executeSquareJobById('900', 'admin-1');
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.httpStatus, 429);
  assert.equal(rateLimited.status, 'RETRY_SCHEDULED');
  assert.equal(quotaOutcome, 'RELEASE');
  const retryQuery = queries.find((q) => q.sql.includes('make_interval(secs=>$6)'));
  assert.ok(retryQuery);
  assert.ok(retryQuery.values[5] >= 120);

  // Also check square-client parses Retry-After header on 429
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: '220009', message: 'rate limit' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': '180' },
  });
  try {
    await assert.rejects(
      publishSquarePost('mock-key', 'Hello Square'),
      (err) => err instanceof SquareApiError && err.status === 429 && err.retryAfterSeconds === 180,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('24h unpublished draft cleanup removes expired drafts safely and preserves all published history and financial records', async () => {
  const executedQueries = [];
  const client = {
    async query(sql, values = []) {
      executedQueries.push({ sql, values });
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }], rowCount: 1 };
      if (sql.includes('COUNT(*)::INT AS count')) return { rows: [{ count: 3 }], rowCount: 1 };
      if (sql.includes('DELETE FROM public.square_post_history')) return { rowCount: 2, rows: [] };
      if (sql.includes('DELETE FROM public.square_post_queue')) return { rowCount: 4, rows: [] };
      if (sql.includes('DELETE FROM public.square_media_assets')) return { rowCount: 1, rows: [] };
      if (sql.includes('DELETE FROM public.square_signal_events')) return { rowCount: 2, rows: [] };
      if (sql.includes('DELETE FROM public.square_notification_events')) return { rowCount: 5, rows: [] };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const cleanupMod = compileTs('lib/social-automation/cleanup.ts', {
    DB: { pool: () => ({ async connect() { return client; } }) },
  });

  // Dry run reports counts without deleting and clamps maxAgeHours >= 24
  const dryRes = await cleanupMod.cleanupExpiredUnpublishedDrafts({ maxAgeHours: 1, dryRun: true });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.deleted.squareQueue, 3);
  assert.equal(executedQueries.some((q) => q.sql.includes('DELETE FROM')), false);

  executedQueries.length = 0;
  const runRes = await cleanupMod.cleanupExpiredUnpublishedDrafts({ maxAgeHours: 24, batchSize: 100, dryRun: false });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.dryRun, false);
  assert.deepEqual(runRes.deleted, {
    squareHistory: 2,
    squareQueue: 4,
    squareMedia: 1,
    squareEvents: 2,
    squareNotifications: 5,
  });

  const sqlAll = executedQueries.map((q) => q.sql).join('\n');
  assert.match(sqlAll, /status NOT IN \('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME'\)/);
  assert.match(sqlAll, /q\.status NOT IN \('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME'\)/);
  assert.doesNotMatch(sqlAll, /DELETE FROM public\.(market_signals|signal_events|signal_performance|trade_executions)/i);
});

test('Admin approve, schedule, and preview enforce Signal Quality eligibility and expose quality/demo metadata', async () => {
  let decisionStatus = 'WAIT';
  let deterministicApproved = false;
  const dbStub = {
    async query(sql) {
      if (sql.includes('FROM public.square_post_queue q')) {
        return {
          rowCount: 1,
          rows: [{
            status: 'AWAITING_APPROVAL',
            content: null,
            custom_content_edited: false,
            scheduled_for: null,
            event_id: '901',
            signal_id: '101',
            event_type: 'ENTRY_READY',
            payload: basePayload(),
            publishing_mode: 'MANUAL_APPROVAL',
            maximum_signal_age_seconds: 300,
            custom_hashtags: ['#SmartExit'],
            custom_hashtags_enabled: true,
            watermark_text: 'ETHcryptohub',
            automatic_cashtags: true,
            chart_attachment_enabled: false,
            arrows_enabled: true,
            chart_timeframe: '15m',
            candle_count: 80,
            image_width: 1080,
            image_height: 1080,
            chart_theme: 'dark',
            templates: {},
          }],
        };
      }
      if (sql.includes('FROM public.market_signals')) return { rowCount: 1, rows: [baseSignal()] };
      if (sql.includes('FROM public.signal_quality_decisions')) {
        return {
          rowCount: 1,
          rows: [baseDecision({ decision_status: decisionStatus, deterministic_approved: deterministicApproved })],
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
      if (sql.includes('AS exists') && sql.includes('FROM public.square_post_history')) {
        return { rowCount: 1, rows: [{ exists: false }] };
      }
      return { rowCount: 1, rows: [{ id: '10' }] };
    },
  };

  const eligibilityStub = compileTs('lib/social-automation/signal-eligibility.ts', {
    DB: dbStub,
    '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
  });
  const commonStubs = {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '../../../../../lib/auth': { AuthError: class extends Error {}, requireAdmin: async () => ({ id: 'admin-1', role: 'admin' }) },
    '../../../../../lib/http': { validCsrf: () => true },
    '../../../../../lib/db': dbStub,
    '../../../../../lib/social-automation/signal-eligibility': eligibilityStub,
    '../../../../../lib/social-automation/templates': compileTs('lib/social-automation/templates.ts', {
      './hashtags': compileTs('lib/social-automation/hashtags.ts', {}),
    }),
    '../../../../../lib/social-automation/chart-data': { async fetchSignalCandles() { return []; } },
    '../../../../../lib/social-automation/charts/chart-generator': compileTs('lib/social-automation/charts/chart-generator.ts', {}),
  };

  const approveRoute = compileTs('app/api/admin/square/approve/route.ts', commonStubs);
  const scheduleRoute = compileTs('app/api/admin/square/schedule/route.ts', commonStubs);
  const previewRoute = compileTs('app/api/admin/square/preview/route.ts', commonStubs);

  const approveBlocked = await approveRoute.POST({ json: async () => ({ queueId: 10 }) });
  assert.equal(approveBlocked.status, 409);
  assert.match(approveBlocked.body.error, /SIGNAL_VERDICT_WAIT/);

  const scheduleBlocked = await scheduleRoute.POST({
    json: async () => ({ queueId: 10, scheduledFor: new Date(Date.now() + 600_000).toISOString() }),
  });
  assert.equal(scheduleBlocked.status, 409);
  assert.match(scheduleBlocked.body.error, /SIGNAL_VERDICT_WAIT/);

  // Preview reports eligibility=false for WAIT, then eligible=true once APPROVE
  const previewBlocked = await previewRoute.GET({ nextUrl: new URL('https://example.test/api/admin/square/preview?id=10') });
  assert.equal(previewBlocked.status, 200);
  assert.equal(previewBlocked.body.previewOnly, true);
  assert.equal(previewBlocked.body.publicPostCreated, false);
  assert.equal(previewBlocked.body.eligibility.eligible, false);
  assert.equal(previewBlocked.body.eligibility.decisionStatus, 'WAIT');

  decisionStatus = 'APPROVE';
  deterministicApproved = true;
  const previewApproved = await previewRoute.GET({ nextUrl: new URL('https://example.test/api/admin/square/preview?id=10') });
  assert.equal(previewApproved.status, 200);
  assert.equal(previewApproved.body.eligibility.eligible, true);
  assert.equal(previewApproved.body.eligibility.qualityScore, 92);
  assert.match(previewApproved.body.content, /Quality Score: 92\/100/);
  assert.match(previewApproved.body.content, /Automated market analysis\. Manage your own risk\./);
  assert.doesNotMatch(previewApproved.body.content, /DEMO\s*\/\s*Testing|Demo\/testing|Demo Mode|Testing Mode/i);
});
