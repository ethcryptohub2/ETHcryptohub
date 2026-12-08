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
  mod.require = (key) => (Object.hasOwn(stubs, key) ? stubs[key] : delegate(key));
  mod._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    filename,
  );
  return mod.exports;
}

function createGuardianHarness(options = {}) {
  let lockTail = Promise.resolve();
  let nextDecisionId = 1;
  let nextSignalId = 100;
  const decisions = [];
  const decisionEvents = [];
  const signals = [...(options.initialSignals ?? [])];
  const settings = options.settings === undefined
    ? {
        enabled: true,
        shadow_mode: true,
        customer_enforcement_enabled: false,
        minimum_quality_score: 85,
        minimum_risk_reward: 2,
        maximum_approved_daily: 5,
        maximum_consecutive_losses: 2,
        symbol_cooldown_minutes: options.cooldownMinutes ?? 30,
      }
    : options.settings;
  const schemaPresent = options.schemaPresent ?? true;

  async function acquireLock() {
    const previous = lockTail;
    let unlock;
    lockTail = new Promise((resolve) => {
      unlock = resolve;
    });
    await previous;
    return unlock;
  }

  const supervisor = loadTs('lib/signal-quality-supervisor.ts', {});
  const gate = loadTs('lib/signal-quality-gate.ts', {
    './ai/agent-runtime': {
      getSignalQualitySupervisorAdvisory: async () => ({ status: 'SKIPPED', reason: 'ISOLATED_TEST' }),
    },
    './signal-quality-supervisor': supervisor,
  });

  function makeClient() {
    let unlock = null;
    return {
      async query(sql, values = []) {
        if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          unlock?.();
          unlock = null;
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("to_regclass('public.signal_quality_settings')")) {
          return { rows: [{ present: schemaPresent }], rowCount: 1 };
        }
        if (sql.includes('pg_advisory_xact_lock(734221, 1)')) {
          unlock = await acquireLock();
          return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
        }
        if (sql.includes('FROM public.signal_quality_settings')) {
          return { rows: settings ? [settings] : [], rowCount: settings ? 1 : 0 };
        }
        if (sql.includes('FROM public.market_signals') && sql.includes("status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')")) {
          const [normalized, excludeKey] = values;
          const match = signals
            .filter(
              (s) =>
                supervisor.normalizeSignalSymbol(s.symbol) === normalized &&
                s.signalKey !== excludeKey &&
                ['ACTIVE', 'TP1_HIT', 'TP2_HIT'].includes(s.status),
            )
            .sort((a, b) => b.generatedAtMs - a.generatedAtMs)[0];
          return { rows: match ? [{ id: String(match.id), side: match.side }] : [], rowCount: match ? 1 : 0 };
        }
        if (sql.includes('FROM public.market_signals') && sql.includes("status NOT IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')")) {
          const [normalized, excludeKey] = values;
          const match = signals
            .filter(
              (s) =>
                supervisor.normalizeSignalSymbol(s.symbol) === normalized &&
                s.signalKey !== excludeKey &&
                !['ACTIVE', 'TP1_HIT', 'TP2_HIT'].includes(s.status),
            )
            .sort((a, b) => (b.closedAtMs ?? b.generatedAtMs) - (a.closedAtMs ?? a.generatedAtMs))[0];
          return {
            rows: match
              ? [{ id: String(match.id), side: match.side, closed_at: match.closedAt ?? null }]
              : [],
            rowCount: match ? 1 : 0,
          };
        }
        if (sql.includes('SELECT COUNT(*)::int AS approved FROM public.signal_quality_decisions')) {
          return { rows: [{ approved: decisions.filter((d) => d.deterministicApproved).length }], rowCount: 1 };
        }
        if (sql.includes('FROM public.market_signals WHERE signal_key = $1')) {
          const [key] = values;
          const found =
            signals.some((s) => s.signalKey === key) || decisions.some((d) => d.signalKey === key);
          return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.includes('FROM public.trade_executions')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO public.signal_quality_decisions')) {
          const id = String(nextDecisionId++);
          decisions.push({
            id,
            signalKey: values[0],
            scannerType: values[1],
            symbol: values[2],
            side: values[3],
            deterministicApproved: values[7],
            effectiveApproved: values[8],
            status: values[10],
            riskFlags: JSON.parse(values[11]),
            reasons: JSON.parse(values[12]),
          });
          return { rows: [{ id }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO public.signal_quality_decision_events')) {
          decisionEvents.push({
            eventKey: values[0],
            decisionId: values[1],
            signalKey: values[2],
            normalizedSymbol: values[3],
            scannerType: values[4],
            symbol: values[5],
            side: values[6],
            deterministicApproved: values[7],
            effectiveApproved: values[8],
            reasons: JSON.parse(values[10]),
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE public.signal_quality_decisions SET signal_id=$2 WHERE id=$1')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO public.market_signals')) {
          const id = String(nextSignalId++);
          signals.push({
            id,
            signalKey: values[0],
            scannerType: values[1] === 'HIGH_RISK' ? 'HIGH_RISK' : 'STANDARD',
            symbol: values[1] === 'HIGH_RISK' ? values[1] : values[1],
            side: values[2],
            status: 'ACTIVE',
            generatedAtMs: Date.now(),
          });
          return { rows: [{ id }], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in guardian isolation test: ${sql}`);
      },
      release() {},
    };
  }

  async function submit(input) {
    const client = makeClient();
    await client.query('BEGIN');
    try {
      const isLong = input.side === 'LONG';
      const entryPrice = input.entryPrice ?? 100;
      const decision = await gate.evaluateSharedSignalApproval(client, {
        signalKey: input.signalKey,
        scannerType: input.scannerType,
        symbol: input.symbol,
        side: input.side,
        timeframe: input.timeframe ?? '15m',
        generatedAtMs: input.generatedAtMs,
        evaluatedAtMs: input.evaluatedAtMs,
        entryPrice,
        currentPrice: input.currentPrice ?? entryPrice,
        stopLoss: input.stopLoss ?? (isLong ? 99 : 101),
        tp3: input.tp3 ?? (isLong ? 104 : 96),
        setupScore: input.setupScore ?? 92,
        quoteVolume24h: input.quoteVolume24h ?? 50_000_000,
        relativeVolume: input.relativeVolume ?? 1.8,
        atr: input.atr ?? 1,
        supertrend: isLong ? 'BULLISH' : 'BEARISH',
        emaDirection: isLong ? 'BULLISH' : 'BEARISH',
        btcRegime: 'NEUTRAL',
        structureAligned: input.structureAligned ?? true,
        structureReversalConfirmed: input.structureReversalConfirmed ?? true,
        rsi: input.rsi ?? (isLong ? 60 : 40),
        macdLine: input.macdLine ?? (isLong ? 1 : -1),
        macdSignal: input.macdSignal ?? (isLong ? 0.8 : -0.8),
        macdHistogram: input.macdHistogram ?? (isLong ? 0.2 : -0.2),
        adx: input.adx ?? 30,
        vwap: input.vwap ?? (isLong ? 99 : 101),
        ema9: input.ema9 ?? (isLong ? 100.5 : 99.5),
        ema20: input.ema20 ?? (isLong ? 99 : 101),
        ema50: input.ema50 ?? (isLong ? 98 : 102),
        ema200: input.ema200 ?? (isLong ? 95 : 105),
        support: input.support ?? (isLong ? 95 : 90),
        resistance: input.resistance ?? (isLong ? 110 : 105),
        priceChangePercent24h: input.priceChangePercent24h ?? (isLong ? 2 : -2),
        aiAdvisory: input.aiAdvisory ?? {
          source: 'AI_HUB',
          decision: 'APPROVE',
          quality_score: 95,
        },
        inputSnapshot: input.inputSnapshot ?? { price: entryPrice },
        duplicate: false,
      });
      if (decision.effectiveApproved) {
        signals.push({
          id: String(nextSignalId++),
          signalKey: input.signalKey,
          scannerType: input.scannerType,
          symbol: input.symbol,
          side: input.side,
          status: input.insertStatus ?? 'ACTIVE',
          generatedAtMs: input.generatedAtMs,
        });
      }
      await client.query('COMMIT');
      return decision;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  return { gate, supervisor, submit, signals, decisions, decisionEvents, makeClient };
}

test('Guardian enforces single active signal per normalized coin across Standard + High-Risk and aliases', async () => {
  const h = createGuardianHarness();
  const baseMs = Date.UTC(2026, 11, 4, 8, 0);

  const first = await h.submit({
    signalKey: 'std-btc-short-1',
    scannerType: 'STANDARD',
    symbol: 'BTC/USDT:USDT',
    side: 'SHORT',
    generatedAtMs: baseMs,
    evaluatedAtMs: baseMs + 60_000,
  });
  assert.equal(first.effectiveApproved, true);

  // Same normalized coin from High-Risk with perpetual alias and same direction must be rejected
  const sameDir = await h.submit({
    signalKey: 'hr-btc-short-1',
    scannerType: 'HIGH_RISK',
    symbol: 'BTC-USDT-PERP',
    side: 'SHORT',
    generatedAtMs: baseMs + 2 * 60_000,
    evaluatedAtMs: baseMs + 3 * 60_000,
  });
  assert.equal(sameDir.effectiveApproved, false);
  assert.ok(sameDir.reasons.includes('ACTIVE_SYMBOL_SIGNAL_EXISTS'));

  // Same normalized coin in TP1_HIT state with opposite direction must also be rejected
  h.signals[0].status = 'TP1_HIT';
  const oppositeDir = await h.submit({
    signalKey: 'hr-btc-long-1',
    scannerType: 'HIGH_RISK',
    symbol: 'BTCUSDT',
    side: 'LONG',
    generatedAtMs: baseMs + 5 * 60_000,
    evaluatedAtMs: baseMs + 6 * 60_000,
  });
  assert.equal(oppositeDir.effectiveApproved, false);
  assert.ok(oppositeDir.reasons.includes('ACTIVE_SYMBOL_SIGNAL_EXISTS'));

  // Distinct asset like WBTCUSDT is NOT normalized to BTC and remains independent
  const wbtc = await h.submit({
    signalKey: 'std-wbtc-long-1',
    scannerType: 'STANDARD',
    symbol: 'WBTCUSDT',
    side: 'LONG',
    generatedAtMs: baseMs + 5 * 60_000,
    evaluatedAtMs: baseMs + 6 * 60_000,
  });
  assert.equal(wbtc.effectiveApproved, true);
});

test('Guardian rejects same-direction duplicates and opposite-direction BTC SHORT -> BTC LONG within 10-15 min', async () => {
  const closedAtMs = Date.UTC(2026, 11, 4, 8, 0);
  const h = createGuardianHarness({
    cooldownMinutes: 30,
    initialSignals: [
      {
        id: '10',
        signalKey: 'std-btc-short-closed',
        scannerType: 'STANDARD',
        symbol: 'BTCUSDT',
        side: 'SHORT',
        status: 'STOP_LOSS_HIT',
        generatedAtMs: closedAtMs - 15 * 60_000,
        closedAtMs,
        closedAt: new Date(closedAtMs).toISOString(),
      },
    ],
  });

  // Opposite-direction BTC LONG 10 minutes after BTC SHORT closure (even with structure reversal confirmed) -> blocked by 30m cooldown
  const opposite10m = await h.submit({
    signalKey: 'hr-btc-long-10m',
    scannerType: 'HIGH_RISK',
    symbol: 'BTCUSDT',
    side: 'LONG',
    generatedAtMs: closedAtMs + 5 * 60_000,
    evaluatedAtMs: closedAtMs + 10 * 60_000,
    structureReversalConfirmed: true,
  });
  assert.equal(opposite10m.effectiveApproved, false);
  assert.ok(opposite10m.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));

  // Opposite-direction BTC LONG 15 minutes after closure without structure reversal -> blocked by both cooldown & reversal
  const opposite15m = await h.submit({
    signalKey: 'std-btc-long-15m',
    scannerType: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'LONG',
    generatedAtMs: closedAtMs + 12 * 60_000,
    evaluatedAtMs: closedAtMs + 15 * 60_000,
    structureReversalConfirmed: false,
  });
  assert.equal(opposite15m.effectiveApproved, false);
  assert.ok(opposite15m.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));
  assert.ok(opposite15m.reasons.includes('OPPOSITE_SIGNAL_REVERSAL_UNCONFIRMED'));

  // Same-direction BTC SHORT 12 minutes after closure -> blocked by cooldown
  const sameDir12m = await h.submit({
    signalKey: 'std-btc-short-12m',
    scannerType: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'SHORT',
    generatedAtMs: closedAtMs + 10 * 60_000,
    evaluatedAtMs: closedAtMs + 12 * 60_000,
  });
  assert.equal(sameDir12m.effectiveApproved, false);
  assert.ok(sameDir12m.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));

  // Re-submitting exact same signalKey of closed signal -> DUPLICATE_SIGNAL
  const exactDup = await h.submit({
    signalKey: 'std-btc-short-closed',
    scannerType: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'SHORT',
    generatedAtMs: closedAtMs + 40 * 60_000,
    evaluatedAtMs: closedAtMs + 41 * 60_000,
  });
  assert.equal(exactDup.effectiveApproved, false);
  assert.ok(exactDup.reasons.includes('DUPLICATE_SIGNAL'));
});

test('Guardian honors 30-60 minute cooldown range and fails closed on out-of-range cooldowns', async () => {
  const closedAtMs = Date.UTC(2026, 11, 4, 8, 0);
  const baseClosed = {
    id: '20',
    signalKey: 'eth-short-closed',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'SHORT',
    status: 'COMPLETED',
    generatedAtMs: closedAtMs - 15 * 60_000,
    closedAtMs,
    closedAt: new Date(closedAtMs).toISOString(),
  };

  // 45-minute cooldown blocks at +44m and admits at +45m when structure reversal is confirmed
  const h45 = createGuardianHarness({ cooldownMinutes: 45, initialSignals: [baseClosed] });
  const at44m = await h45.submit({
    signalKey: 'eth-long-44m',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    generatedAtMs: closedAtMs + 40 * 60_000,
    evaluatedAtMs: closedAtMs + 44 * 60_000,
    structureReversalConfirmed: true,
  });
  assert.equal(at44m.effectiveApproved, false);
  assert.ok(at44m.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));

  const at45m = await h45.submit({
    signalKey: 'eth-long-45m',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    generatedAtMs: closedAtMs + 40 * 60_000,
    evaluatedAtMs: closedAtMs + 45 * 60_000,
    structureReversalConfirmed: true,
  });
  assert.equal(at45m.effectiveApproved, true);

  // 60-minute max cooldown blocks at +59m and admits at +60m
  const h60 = createGuardianHarness({ cooldownMinutes: 60, initialSignals: [baseClosed] });
  const at59m = await h60.submit({
    signalKey: 'eth-short-59m',
    scannerType: 'HIGH_RISK',
    symbol: 'ETHUSDT',
    side: 'SHORT',
    generatedAtMs: closedAtMs + 55 * 60_000,
    evaluatedAtMs: closedAtMs + 59 * 60_000,
  });
  assert.equal(at59m.effectiveApproved, false);
  assert.ok(at59m.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));

  const at60m = await h60.submit({
    signalKey: 'eth-short-60m',
    scannerType: 'HIGH_RISK',
    symbol: 'ETHUSDT',
    side: 'SHORT',
    generatedAtMs: closedAtMs + 55 * 60_000,
    evaluatedAtMs: closedAtMs + 60 * 60_000,
  });
  assert.equal(at60m.effectiveApproved, true);

  // Out-of-range cooldown (e.g. 15m or 90m) fails closed
  for (const invalidMinutes of [15, 90]) {
    const hInvalid = createGuardianHarness({ cooldownMinutes: invalidMinutes });
    const res = await hInvalid.submit({
      signalKey: `sol-long-invalid-${invalidMinutes}`,
      scannerType: 'STANDARD',
      symbol: 'SOLUSDT',
      side: 'LONG',
      generatedAtMs: closedAtMs,
      evaluatedAtMs: closedAtMs + 60_000,
    });
    assert.equal(res.effectiveApproved, false);
    assert.ok(res.reasons.includes('SYMBOL_COOLDOWN_POLICY_INVALID'));
  }
});

test('Guardian serializes concurrent worker insertions across Standard & High-Risk opposite directions', async () => {
  const h = createGuardianHarness();
  const baseMs = Date.UTC(2026, 11, 4, 9, 0);

  const submissions = [
    h.submit({
      signalKey: 'concurrent-std-btc-short',
      scannerType: 'STANDARD',
      symbol: 'BTC/USDT:USDT',
      side: 'SHORT',
      generatedAtMs: baseMs,
      evaluatedAtMs: baseMs + 60_000,
    }),
    h.submit({
      signalKey: 'concurrent-hr-btc-long',
      scannerType: 'HIGH_RISK',
      symbol: 'BTC-USDT-PERP',
      side: 'LONG',
      generatedAtMs: baseMs + 10_000,
      evaluatedAtMs: baseMs + 60_000,
    }),
    h.submit({
      signalKey: 'concurrent-hr-btc-short',
      scannerType: 'HIGH_RISK',
      symbol: 'BTCUSDT',
      side: 'SHORT',
      generatedAtMs: baseMs + 20_000,
      evaluatedAtMs: baseMs + 60_000,
    }),
  ];

  const results = await Promise.all(submissions);
  const approved = results.filter((r) => r.effectiveApproved);
  const rejected = results.filter((r) => !r.effectiveApproved);

  assert.equal(approved.length, 1);
  assert.equal(rejected.length, 2);
  for (const r of rejected) {
    assert.ok(r.reasons.includes('ACTIVE_SYMBOL_SIGNAL_EXISTS'));
  }
  assert.equal(h.signals.length, 1);
});

test('Guardian fails closed on missing schema/settings without breaking existing trade monitoring', async () => {
  const baseMs = Date.UTC(2026, 11, 4, 10, 0);

  // Missing Guardian schema -> fail closed
  const missingSchema = createGuardianHarness({ schemaPresent: false });
  const schemaRes = await missingSchema.submit({
    signalKey: 'fail-closed-schema',
    scannerType: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'LONG',
    generatedAtMs: baseMs,
    evaluatedAtMs: baseMs + 60_000,
  });
  assert.equal(schemaRes.effectiveApproved, false);
  assert.equal(schemaRes.deterministicApproved, false);
  assert.ok(schemaRes.reasons.includes('QUALITY_SCHEMA_NOT_DEPLOYED'));

  // Missing settings row -> fail closed
  const missingSettings = createGuardianHarness({ settings: null });
  const settingsRes = await missingSettings.submit({
    signalKey: 'fail-closed-settings',
    scannerType: 'HIGH_RISK',
    symbol: 'ETHUSDT',
    side: 'SHORT',
    generatedAtMs: baseMs,
    evaluatedAtMs: baseMs + 60_000,
  });
  assert.equal(settingsRes.effectiveApproved, false);
  assert.equal(settingsRes.deterministicApproved, false);
  assert.ok(settingsRes.reasons.includes('QUALITY_SETTINGS_NOT_CONFIGURED'));

  // Existing active signal lifecycle monitoring continues independently of Guardian
  const updates = [];
  const insertedEvents = [];
  const generatedAt = Date.UTC(2026, 11, 4, 9, 0);
  const candleOpen = Date.UTC(2026, 11, 4, 9, 15);
  const candleClose = Date.UTC(2026, 11, 4, 9, 30) - 1;
  const now = Date.UTC(2026, 11, 4, 9, 31);

  const mockActiveSignal = {
    id: '9001',
    signal_key: 'BTCUSDT:15m:LONG:existing',
    legacy_scalping_signal_id: null,
    scanner_type: 'STANDARD',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    side: 'LONG',
    status: 'ACTIVE',
    entry_status: 'ENTERED',
    generated_at: new Date(generatedAt).toISOString(),
    lifecycle_checked_at: new Date(generatedAt).toISOString(),
    entry_expires_at: new Date(generatedAt + 60 * 60_000).toISOString(),
    expires_at: new Date(generatedAt + 120 * 60_000).toISOString(),
    entry_price: '100',
    entry_zone_low: '99.5',
    entry_zone_high: '100.5',
    initial_stop: '98',
    tp1: '102',
    tp2: '104',
    tp3: '106',
    latest_price: '100',
    setup_score: 90,
  };

  const client = {
    async query(sql, values = []) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM public.market_signals WHERE id = $1 FOR UPDATE')) {
        return {
          rows: [{ status: 'ACTIVE', entry_status: 'ENTERED', entry_price: '100', setup_score: 90 }],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.signal_events')) {
        insertedEvents.push({ eventType: values[2], price: values[4] });
        return { rows: [{ id: '1' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE public.market_signals')) {
        updates.push({ sql, values });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const lifecycle = loadTs('lib/signal-lifecycle.ts', {
    './db': {
      pool: () => ({ connect: async () => client }),
      query: async (sql) => {
        if (sql.includes('FROM public.market_signals')) return { rows: [mockActiveSignal], rowCount: 1 };
        throw new Error(`Unexpected lifecycle query: ${sql}`);
      },
    },
    './notifications': { flushSignalNotifications: async () => {} },
  });

  const mockFetch = async () =>
    new Response(
      JSON.stringify([[candleOpen, '100', '102.5', '99.5', '102.2', '1000', candleClose]]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  await lifecycle.processPersistedSignalLifecycle(
    { exchange: 'BINANCE', market: 'USD-M_PERPETUAL', symbols: [{ symbol: 'BTCUSDT', lastPrice: 102.2 }] },
    now,
    mockFetch,
  );

  assert.ok(insertedEvents.some((e) => e.eventType === 'TP1_HIT'));
  assert.ok(updates.some((u) => u.values[1] === 'TP1_HIT'));
});
