import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, stubs) {
  const filename = path.resolve(file);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  mod.require = (key) => Object.hasOwn(stubs, key) ? stubs[key] : delegate(key);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return mod.exports;
}

function sharedStore() {
  let lockTail = Promise.resolve();
  let nextDecisionId = 0;
  const activeSignals = [];
  async function acquireLock() {
    const previous = lockTail;
    let unlock;
    lockTail = new Promise((resolve) => { unlock = resolve; });
    await previous;
    return unlock;
  }
  const settings = {
    enabled: false,
    shadow_mode: true,
    customer_enforcement_enabled: false,
    minimum_quality_score: 85,
    minimum_risk_reward: 2,
    maximum_approved_daily: 5,
    maximum_consecutive_losses: 2,
    symbol_cooldown_minutes: 30,
  };
  const supervisor = load('lib/signal-quality-supervisor.ts', {});
  const gate = load('lib/signal-quality-gate.ts', {
    './ai/agent-runtime': {
      getSignalQualitySupervisorAdvisory: async () => ({ status: 'SKIPPED' }),
    },
    './signal-quality-supervisor': supervisor,
  });
  function client() {
    let unlock = null;
    return {
      async query(sql, values = []) {
        if (sql === 'BEGIN') return { rows: [] };
        if (sql.includes("to_regclass('public.signal_quality_settings')")) return { rows: [{ present: true }] };
        if (sql.includes('pg_advisory_xact_lock')) {
          unlock = await acquireLock();
          return { rows: [] };
        }
        if (sql.includes('FROM public.signal_quality_settings')) return { rows: [settings] };
        if (sql.includes('FROM public.market_signals') && sql.includes("status IN ('ACTIVE'")) {
          return {
            rows: activeSignals
              .filter((signal) => signal.normalizedSymbol === values[0] && signal.signalKey !== values[1])
              .slice(0, 1)
              .map((signal) => ({ id: signal.id, side: signal.side })),
          };
        }
        if (sql.includes('FROM public.market_signals') && sql.includes('status NOT IN')) return { rows: [] };
        if (sql.includes('FROM public.market_signals WHERE signal_key = $1')) {
          const found = activeSignals.some((signal) => signal.signalKey === values[0]);
          return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.includes('COUNT(*)::int AS approved')) return { rows: [{ approved: 0 }] };
        if (sql.includes('INSERT INTO public.signal_quality_decisions')) {
          nextDecisionId += 1;
          return { rows: [{ id: String(nextDecisionId) }] };
        }
        if (sql.includes('INSERT INTO public.signal_quality_decision_events')) return { rows: [] };
        if (sql.includes('INSERT INTO public.market_signals')) {
          const [signalKey, symbol, side] = values;
          activeSignals.push({
            id: `active-${activeSignals.length + 1}`,
            signalKey,
            symbol,
            side,
            normalizedSymbol: supervisor.normalizeSignalSymbol(symbol),
          });
          return { rows: [] };
        }
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          unlock?.();
          unlock = null;
          return { rows: [] };
        }
        throw new Error(`Unexpected SQL in guardian test: ${sql}`);
      },
    };
  }
  return { client, gate };
}

function completeEvidence() {
  return {
    rsi: 58,
    macdLine: 0.4,
    macdSignal: 0.2,
    macdHistogram: 0.2,
    adx: 24,
    vwap: 99.5,
    ema9: 100.5,
    ema20: 100.2,
    ema50: 99.8,
    ema200: 99,
    support: 98,
    resistance: 105,
    priceChangePercent24h: 1,
  };
}

test('transaction lock serializes Standard and High-Risk admissions for the same normalized coin', async () => {
  const store = sharedStore();
  async function submit(scannerType, signalKey, symbol) {
    const client = store.client();
    const now = Date.now();
    await client.query('BEGIN');
    const decision = await store.gate.evaluateSharedSignalApproval(client, {
      signalKey,
      scannerType,
      symbol,
      side: 'LONG',
      timeframe: '15m',
      ...completeEvidence(),
      generatedAtMs: now - 1_000,
      evaluatedAtMs: now,
      entryPrice: 101,
      stopLoss: 99,
      tp3: 106,
      setupScore: 92,
      quoteVolume24h: 50_000_000,
      relativeVolume: 1.8,
      atr: 1,
      supertrend: 'BULLISH',
      emaDirection: 'BULLISH',
      btcRegime: 'NEUTRAL',
      structureAligned: true,
      structureReversalConfirmed: true,
      duplicate: false,
      aiAdvisory: {
        source: 'AI_HUB',
        decision: 'APPROVE',
        quality_score: 92,
        evidence: ['AI approved'],
        risks: [],
        shadow_mode: false,
        latency_ms: 10,
        request_id: `req-${signalKey}`,
      },
    });
    if (decision.effectiveApproved) {
      await client.query('INSERT INTO public.market_signals', [signalKey, symbol, 'LONG']);
    }
    await client.query('COMMIT');
    return decision;
  }

  const results = await Promise.all([
    submit('STANDARD', 'standard-1', 'BTC/USDT'),
    submit('HIGH_RISK', 'high-risk-1', 'BTCUSDT'),
  ]);
  assert.equal(results.filter((result) => result.effectiveApproved).length, 1);
  const rejected = results.find((result) => !result.effectiveApproved);
  assert.ok(rejected?.reasons.includes('ACTIVE_SYMBOL_SIGNAL_EXISTS'));
});

test('duplicate signal keys are rejected even in shadow mode and with the supervisor disabled', async () => {
  const store = sharedStore();
  const client = store.client();
  async function evaluate() {
    const now = Date.now();
    await client.query('BEGIN');
    const decision = await store.gate.evaluateSharedSignalApproval(client, {
      signalKey: 'same-signal-key',
      scannerType: 'STANDARD',
      symbol: 'ETHUSDT',
      side: 'LONG',
      timeframe: '15m',
      ...completeEvidence(),
      generatedAtMs: now - 1_000,
      evaluatedAtMs: now,
      entryPrice: 101,
      stopLoss: 99,
      tp3: 106,
      setupScore: 92,
      quoteVolume24h: 50_000_000,
      relativeVolume: 1.8,
      atr: 1,
      supertrend: 'BULLISH',
      emaDirection: 'BULLISH',
      btcRegime: 'NEUTRAL',
      structureAligned: true,
      structureReversalConfirmed: true,
      duplicate: false,
      aiAdvisory: {
        source: 'AI_HUB',
        decision: 'APPROVE',
        quality_score: 92,
        evidence: ['AI approved'],
        risks: [],
        shadow_mode: false,
        latency_ms: 10,
        request_id: 'req-dup',
      },
    });
    if (decision.effectiveApproved) {
      await client.query('INSERT INTO public.market_signals', ['same-signal-key', 'ETHUSDT', 'LONG']);
    }
    await client.query('COMMIT');
    return decision;
  }
  const initial = await evaluate();
  assert.equal(initial.effectiveApproved, true);
  assert.equal(initial.status, 'APPROVE');
  const duplicate = await evaluate();
  assert.equal(duplicate.effectiveApproved, false);
  assert.equal(duplicate.status, 'REJECT');
  assert.ok(duplicate.reasons.includes('DUPLICATE_SIGNAL'));
});

test('missing evidence fails closed even when quality controls are disabled', async () => {
  const store = sharedStore();
  const client = store.client();
  await client.query('BEGIN');
  const decision = await store.gate.evaluateSharedSignalApproval(client, {
    signalKey: 'missing-evidence-disabled-gate',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: 100,
    stopLoss: 99,
    tp3: 102,
    setupScore: 90,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'NEUTRAL',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
  });
  await client.query('COMMIT');

  assert.equal(decision.status, 'WAIT');
  assert.equal(decision.effectiveApproved, false);
  assert.ok(decision.reasons.includes('EVIDENCE_INCOMPLETE'));
});

test('AI Hub verdicts fail closed: only AI APPROVE produces effectiveApproved=true', async () => {
  const store = sharedStore();
  for (const aiDecision of ['APPROVE', 'REJECT', 'WAIT']) {
    const client = store.client();
    const now = Date.now();
    await client.query('BEGIN');
    const decision = await store.gate.evaluateSharedSignalApproval(client, {
      signalKey: `ai-advisory-${aiDecision.toLowerCase()}`,
      scannerType: 'STANDARD',
      symbol: 'ETHUSDT',
      side: 'LONG',
      timeframe: '15m',
      ...completeEvidence(),
      generatedAtMs: now - 1_000,
      evaluatedAtMs: now,
      entryPrice: 101,
      stopLoss: 99,
      tp3: 106,
      setupScore: 92,
      quoteVolume24h: 50_000_000,
      relativeVolume: 1.8,
      atr: 1,
      supertrend: 'BULLISH',
      emaDirection: 'BULLISH',
      btcRegime: 'NEUTRAL',
      structureAligned: true,
      structureReversalConfirmed: true,
      duplicate: false,
      aiAdvisory: {
        source: 'AI_HUB',
        decision: aiDecision,
        quality_score: 80,
        evidence: ['AI Hub verdict'],
        risks: [],
        shadow_mode: false,
        latency_ms: 10,
        request_id: `request-${aiDecision}`,
      },
    });
    await client.query('COMMIT');

    assert.equal(decision.deterministicApproved, true);
    assert.equal(decision.effectiveApproved, aiDecision === 'APPROVE');
    assert.equal(decision.status, aiDecision);
  }
});

test('gate extracts Standard snapshot indicators and fresh BTCUSDT regime while remaining shadow-only', async () => {
  const supervisor = load('lib/signal-quality-supervisor.ts', {});
  const gate = load('lib/signal-quality-gate.ts', {
    './ai/agent-runtime': {
      getSignalQualitySupervisorAdvisory: async () => ({ status: 'SKIPPED' }),
    },
    './signal-quality-supervisor': supervisor,
  });
  const settings = {
    enabled: true,
    shadow_mode: true,
    customer_enforcement_enabled: false,
    minimum_quality_score: 85,
    minimum_risk_reward: 2,
    maximum_approved_daily: 5,
    maximum_consecutive_losses: 2,
    symbol_cooldown_minutes: 30,
  };
  const client = {
    async query(sql) {
      if (sql.includes("to_regclass('public.signal_quality_settings')")) return { rows: [{ present: true }] };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM public.signal_quality_settings')) return { rows: [settings] };
      if (sql.includes('FROM public.market_signals') && sql.includes("status IN ('ACTIVE'")) return { rows: [] };
      if (sql.includes('FROM public.market_signals') && sql.includes('status NOT IN')) return { rows: [] };
      if (sql.includes('COUNT(*)::int AS approved')) return { rows: [{ approved: 0 }] };
      if (sql.includes('FROM public.market_signals WHERE signal_key = $1')) return { rows: [], rowCount: 0 };
      if (sql.includes("to_regclass('public.scanner_candidate_snapshots')")) return { rows: [{ present: true }] };
      if (sql.includes('FROM public.scanner_candidate_snapshots')) {
        return { rows: [{ candidate_json: { supertrend: { direction: 'BULLISH' }, ema: { direction: 'BULLISH' } } }] };
      }
      if (sql.includes('FROM public.trade_executions')) return { rows: [] };
      if (sql.includes('INSERT INTO public.signal_quality_decisions')) return { rows: [{ id: '99' }] };
      if (sql.includes('INSERT INTO public.signal_quality_decision_events')) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  // Exhausted RSI (80) extracted from snapshot causes deterministicApproved=false,
  // while shadowMode=true keeps effectiveApproved=true (shadow-only).
  const decision = await gate.evaluateSharedSignalApproval(client, {
    signalKey: 'std-eth-overbought',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: 100,
    stopLoss: 99,
    tp3: 103,
    setupScore: 92,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'UNAVAILABLE',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
    inputSnapshot: {
      setup: { tp1: 101, tp2: 102, tp3: 103 },
      indicators: { rsi14: 80, macdLine: 0.4, macdSignal: 0.2, macdHistogram: 0.2, adx14: 25, rollingVwap20: 99 },
      ema: { ema9: 99.8, ema20: 99.2, ema50: 98.5, ema200: 97 },
      supportResistance: { support: 98, resistance: 104 },
    },
  });
  assert.equal(decision.shadowMode, true);
  assert.equal(decision.status, 'REJECT');
  assert.equal(decision.deterministicApproved, false);
  assert.equal(decision.effectiveApproved, false);
  assert.ok(decision.riskFlags.includes('INDICATOR_CONFIRMATION_FAILED'));
  assert.ok(decision.reasons.includes('INDICATOR_CONFIRMATION_FAILED'));
  assert.ok(!decision.reasons.includes('BTC_REGIME_CONFLICT'));

  const missingEvidence = await gate.evaluateSharedSignalApproval(client, {
    signalKey: 'std-eth-missing-evidence',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: 100,
    stopLoss: 99,
    tp3: 103,
    setupScore: 92,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'UNAVAILABLE',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
  });
  assert.equal(missingEvidence.shadowMode, true);
  assert.equal(missingEvidence.status, 'WAIT');
  assert.equal(missingEvidence.effectiveApproved, false);
  assert.ok(missingEvidence.reasons.includes('EVIDENCE_INCOMPLETE'));

  const staleEvidence = await gate.evaluateSharedSignalApproval(client, {
    signalKey: 'std-eth-stale-evidence',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: 1_000,
    evaluatedAtMs: 30 * 60_000 + 1_000,
    entryPrice: 100,
    stopLoss: 99,
    tp3: 103,
    setupScore: 92,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'UNAVAILABLE',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
  });
  assert.equal(staleEvidence.status, 'WAIT');
  assert.equal(staleEvidence.effectiveApproved, false);
  assert.ok(staleEvidence.reasons.includes('STALE_ENTRY'));
});

test('dailyApprovedCount query only counts deterministically approved decisions with Demo trade executions', async () => {
  const supervisor = load('lib/signal-quality-supervisor.ts', {});
  const gate = load('lib/signal-quality-gate.ts', {
    './ai/agent-runtime': {
      getSignalQualitySupervisorAdvisory: async () => ({ status: 'SKIPPED' }),
    },
    './signal-quality-supervisor': supervisor,
  });
  let capturedCountSql = '';
  const client = {
    async query(sql) {
      if (sql.includes("to_regclass('public.signal_quality_settings')")) return { rows: [{ present: true }] };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM public.signal_quality_settings')) {
        return {
          rows: [{
            enabled: true,
            shadow_mode: true,
            customer_enforcement_enabled: false,
            minimum_quality_score: 85,
            minimum_risk_reward: 2,
            maximum_approved_daily: 5,
            maximum_consecutive_losses: 2,
            symbol_cooldown_minutes: 30,
          }],
        };
      }
      if (sql.includes('FROM public.market_signals') && sql.includes("status IN ('ACTIVE'")) return { rows: [] };
      if (sql.includes('FROM public.market_signals') && sql.includes('status NOT IN')) return { rows: [] };
      if (sql.includes('COUNT(*)::int AS approved')) {
        capturedCountSql = sql;
        return { rows: [{ approved: 0 }] };
      }
      if (sql.includes('FROM public.market_signals WHERE signal_key = $1')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM public.trade_executions')) return { rows: [] };
      if (sql.includes('INSERT INTO public.signal_quality_decisions')) return { rows: [{ id: '1' }] };
      if (sql.includes('INSERT INTO public.signal_quality_decision_events')) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const decision = await gate.evaluateSharedSignalApproval(client, {
    signalKey: 'std-sol-parity',
    scannerType: 'STANDARD',
    symbol: 'SOLUSDT',
    side: 'LONG',
    timeframe: '15m',
    ...completeEvidence(),
    resistance: 110,
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: 101,
    stopLoss: 99,
    tp3: 106,
    setupScore: 92,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'NEUTRAL',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
  });
  assert.equal(decision.deterministicApproved, true);
  assert.match(capturedCountSql, /FROM public\.signal_quality_decisions d/i);
  assert.match(capturedCountSql, /EXISTS\s*\(\s*SELECT 1 FROM public\.trade_executions e/i);
  assert.match(capturedCountSql, /e\.environment = 'DEMO'/i);
  assert.match(capturedCountSql, /e\.execution_status IN \('PENDING', 'OPEN', 'PROTECTED', 'CLOSED'\)/i);
});

test('ON CONFLICT preserves existing persisted or approved quality decision when rescanned as DUPLICATE_SIGNAL', async () => {
  let capturedInsertSql = '';
  let fallbackSelectCalled = false;
  const client = {
    async query(sql) {
      if (sql.includes("to_regclass('public.signal_quality_settings')")) return { rows: [{ present: true }] };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM public.signal_quality_settings')) {
        return {
          rows: [{
            enabled: true,
            shadow_mode: false,
            customer_enforcement_enabled: false,
            minimum_quality_score: 85,
            minimum_risk_reward: 2,
            maximum_approved_daily: 5,
            maximum_consecutive_losses: 2,
            symbol_cooldown_minutes: 30,
          }],
        };
      }
      if (sql.includes('FROM public.market_signals') && sql.includes("status IN ('ACTIVE'")) return { rows: [] };
      if (sql.includes('FROM public.market_signals') && sql.includes('status NOT IN')) return { rows: [] };
      if (sql.includes('COUNT(*)::int AS approved')) return { rows: [{ approved: 0 }] };
      if (sql.includes('FROM public.market_signals WHERE signal_key = $1')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql.includes('FROM public.trade_executions')) return { rows: [] };
      if (sql.includes('INSERT INTO public.signal_quality_decisions')) {
        capturedInsertSql = sql;
        // Simulate Postgres ON CONFLICT DO UPDATE ... WHERE skipping update because signal_id IS NOT NULL
        return { rows: [] };
      }
      if (sql.includes('SELECT id::text FROM public.signal_quality_decisions WHERE signal_key = $1')) {
        fallbackSelectCalled = true;
        return { rows: [{ id: 'existing-42' }] };
      }
      if (sql.includes('INSERT INTO public.signal_quality_decision_events')) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const gate = load('lib/signal-quality-gate.ts', {
    './ai/agent-runtime': {
      getSignalQualitySupervisorAdvisory: async () => ({ status: 'SKIPPED' }),
    },
    './signal-quality-supervisor': load('lib/signal-quality-supervisor.ts', {}),
  });
  const decision = await gate.evaluateSharedSignalApproval(client, {
    signalKey: 'std-eth-existing',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    ...completeEvidence(),
    resistance: 110,
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: 101,
    stopLoss: 99,
    tp3: 106,
    setupScore: 92,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'NEUTRAL',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
  });
  assert.equal(decision.decisionId, 'existing-42');
  assert.equal(fallbackSelectCalled, true);
  assert.match(capturedInsertSql, /WHERE public\.signal_quality_decisions\.signal_id IS NULL/i);
  assert.match(capturedInsertSql, /AND public\.signal_quality_decisions\.deterministic_approved = FALSE/i);
});

test('rescanning an un-emitted WAIT/REJECT decision on the same candle does not trigger DUPLICATE_SIGNAL', async () => {
  let capturedDuplicateSql = '';
  const client = {
    async query(sql) {
      if (sql.includes("to_regclass('public.signal_quality_settings')")) return { rows: [{ present: true }] };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM public.signal_quality_settings')) {
        return {
          rows: [{
            id: 1,
            enabled: true,
            shadow_mode: false,
            customer_enforcement_enabled: true,
            minimum_quality_score: 85,
            minimum_risk_reward: 2,
            maximum_approved_daily: 5,
            maximum_consecutive_losses: 2,
            symbol_cooldown_minutes: 30,
          }],
        };
      }
      if (sql.includes('FROM public.market_signals') && sql.includes("status IN ('ACTIVE'")) return { rows: [] };
      if (sql.includes('FROM public.market_signals') && sql.includes('status NOT IN')) return { rows: [] };
      if (sql.includes('COUNT(*)::int AS approved')) return { rows: [{ approved: 0 }] };
      if (sql.includes('FROM public.market_signals WHERE signal_key = $1')) {
        capturedDuplicateSql = sql;
        // Simulate un-emitted WAIT/REJECT row in signal_quality_decisions (signal_id IS NULL AND deterministic_approved = FALSE)
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM public.trade_executions')) return { rows: [] };
      if (sql.includes('INSERT INTO public.signal_quality_decisions')) return { rows: [{ id: 'decision-99' }] };
      if (sql.includes('INSERT INTO public.signal_quality_decision_events')) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const gate = load('lib/signal-quality-gate.ts', {
    './ai/agent-runtime': {
      getSignalQualitySupervisorAdvisory: async () => ({ status: 'SKIPPED' }),
    },
    './signal-quality-supervisor': load('lib/signal-quality-supervisor.ts', {}),
  });
  const decision = await gate.evaluateSharedSignalApproval(client, {
    signalKey: 'std-eth-rescan',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    ...completeEvidence(),
    resistance: null,
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: 101,
    stopLoss: 99,
    tp3: 106,
    setupScore: 92,
    quoteVolume24h: 50_000_000,
    relativeVolume: 1.8,
    atr: 1,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'NEUTRAL',
    structureAligned: true,
    structureReversalConfirmed: true,
    duplicate: false,
    aiAdvisory: {
      source: 'AI_HUB',
      decision: 'APPROVE',
      quality_score: 92,
      evidence: ['AI approved'],
      risks: [],
      shadow_mode: false,
      latency_ms: 10,
      request_id: 'req-rescan',
    },
  });
  assert.match(capturedDuplicateSql, /signal_id IS NOT NULL OR deterministic_approved = TRUE/i);
  assert.equal(decision.status, 'APPROVE');
  assert.equal(decision.deterministicApproved, true);
  assert.equal(decision.reasons.includes('DUPLICATE_SIGNAL'), false);
});
