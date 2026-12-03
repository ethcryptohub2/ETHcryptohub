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

test('transaction lock serializes Standard and High-Risk admissions for the same normalized coin', async () => {
  const store = sharedStore();
  async function submit(scannerType, signalKey, symbol) {
    const client = store.client();
    await client.query('BEGIN');
    const decision = await store.gate.evaluateSharedSignalApproval(client, {
      signalKey,
      scannerType,
      symbol,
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
    await client.query('BEGIN');
    const decision = await store.gate.evaluateSharedSignalApproval(client, {
      signalKey: 'same-signal-key',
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
    if (decision.effectiveApproved) {
      await client.query('INSERT INTO public.market_signals', ['same-signal-key', 'ETHUSDT', 'LONG']);
    }
    await client.query('COMMIT');
    return decision;
  }
  assert.equal((await evaluate()).effectiveApproved, true);
  const duplicate = await evaluate();
  assert.equal(duplicate.effectiveApproved, false);
  assert.ok(duplicate.reasons.includes('DUPLICATE_SIGNAL'));
});
