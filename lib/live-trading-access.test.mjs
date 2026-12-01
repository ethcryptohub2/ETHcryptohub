import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const sourcePath = path.join(directory, 'live-trading-access.ts');
const rows = [];
const queries = [];
let connect;
const originalLoad = Module._load;
let policy;
try {
  Module._load = function fixture(name, parent, main) {
    if (name.endsWith('/db') || name === './db') return {
      query: async (sql, params) => { queries.push({ sql, params }); return { rows }; },
      pool: () => ({ connect: () => connect() }),
    };
    return originalLoad.call(this, name, parent, main);
  };
  const mod = new Module(sourcePath);
  mod.filename = sourcePath;
  mod.paths = Module._nodeModulePaths(directory);
  mod._compile(ts.transpileModule(readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, sourcePath);
  policy = mod.exports;
} finally { Module._load = originalLoad; }

const flags = ['BINANCE_FUTURES_LIVE_TRADING_APPROVED','BINANCE_FUTURES_LIVE_TRADING_ENABLED','SMARTEXIT_LIVE_KILL_SWITCH'];
function setup(t) {
  const before = Object.fromEntries(flags.map((f) => [f, process.env[f]]));
  t.after(() => {
    for (const flag of flags) {
      if (before[flag] === undefined) delete process.env[flag];
      else process.env[flag] = before[flag];
    }
  });
  rows.length = 0;
  queries.length = 0;
  for (const f of flags) delete process.env[f];
}
function grant(overrides = {}) {
  rows.push({ user_id: 7, eligible: true, manual_enabled: true, automatic_enabled: false,
    standard_enabled: true, high_risk_enabled: false, paused: false,
    consented_at: new Date().toISOString(), expires_at: null, max_risk_percent: '0.5', max_leverage: 2,
    max_position_notional: '100', max_concurrent_positions: 1, daily_loss_limit: '25', daily_trade_limit: 3,
    ...overrides });
}

test('Demo bypasses Live policy while Live fails closed at every global gate', async (t) => {
  setup(t);
  assert.equal(await policy.assertLiveAccess(7, 'DEMO', 'CONFIRM', 'STANDARD'), null);
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'GLOBAL_LIVE_GATE_CLOSED' });
  process.env.BINANCE_FUTURES_LIVE_TRADING_APPROVED = 'true';
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'LIVE_ADAPTER_DISABLED' });
  process.env.BINANCE_FUTURES_LIVE_TRADING_ENABLED = 'true';
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'GLOBAL_KILL_SWITCH' });
});

test('authorized manual Standard access cannot imply automatic or High-Risk permission', async (t) => {
  setup(t); grant();
  process.env.BINANCE_FUTURES_LIVE_TRADING_APPROVED = 'true';
  process.env.BINANCE_FUTURES_LIVE_TRADING_ENABLED = 'true';
  process.env.SMARTEXIT_LIVE_KILL_SWITCH = 'false';
  assert.equal((await policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD')).userId, 7);
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'AUTOMATIC', 'STANDARD'), { code: 'LIVE_AUTOMATIC_DISABLED' });
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'HIGH_RISK'), { code: 'LIVE_STRATEGY_DISABLED' });
});

test('missing, paused, expired and unconsented grants are rejected', async (t) => {
  setup(t);
  process.env.BINANCE_FUTURES_LIVE_TRADING_APPROVED = 'true';
  process.env.BINANCE_FUTURES_LIVE_TRADING_ENABLED = 'true';
  process.env.SMARTEXIT_LIVE_KILL_SWITCH = 'false';
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'LIVE_NOT_AUTHORIZED' });
  grant({ paused: true });
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'LIVE_PAUSED' });
  rows[0].paused = false; rows[0].expires_at = '2020-01-01T00:00:00.000Z';
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'LIVE_ACCESS_EXPIRED' });
  rows[0].expires_at = null; rows[0].consented_at = null;
  await assert.rejects(policy.assertLiveAccess(7, 'LIVE', 'CONFIRM', 'STANDARD'), { code: 'LIVE_CONSENT_REQUIRED' });
});

test('customer eligibility stops granting access on expiry or revocation', async (t) => {
  setup(t);
  await assert.rejects(policy.requireLiveEligibility(7), { status: 403 });
  grant();
  assert.equal((await policy.requireLiveEligibility(7)).userId, 7);
  rows[0].expires_at = 'malformed';
  await assert.rejects(policy.requireLiveEligibility(7), { status: 403 });
  rows[0].expires_at = null;
  rows[0].eligible = false;
  await assert.rejects(policy.requireLiveEligibility(7), { status: 403 });
});

test('Live order sizing rejects excessive leverage, current notional, stop risk and missing evidence', () => {
  const limits = { maxLeverage: 2, maxPositionNotional: 100, maxRiskPercent: 1 };
  const order = { leverage: 2, notional: 100, quantity: 1, mark: 100, stop: 95, wallet: 500 };
  assert.doesNotThrow(() => policy.assertLiveOrderSize(limits, order));
  for (const change of [{ leverage: 3 }, { mark: 101 }, { stop: 94 }, { wallet: Number.NaN }]) {
    assert.throws(() => policy.assertLiveOrderSize(limits, { ...order, ...change }), { code: 'LIVE_ORDER_RISK_LIMIT' });
  }
});

test('consent binds the session actor and checks eligibility in the write', async (t) => {
  setup(t);
  await assert.rejects(policy.recordLiveConsent(12), { status: 403 });
  assert.deepEqual(queries[0].params, [12]);
  assert.match(queries[0].sql, /WHERE user_id = \$1 AND eligible AND \(expires_at IS NULL OR expires_at > NOW\(\)\)/);
  grant();
  await policy.recordLiveConsent(7);
  assert.deepEqual(queries[1].params, [7]);
});

test('concurrent account admissions observe committed reservations across separate connections', async (t) => {
  setup(t);
  const committed = [];
  let lock = Promise.resolve();
  connect = async () => {
    let unlock;
    const pending = [];
    return {
      release() {},
      async query(sql) {
        if (sql.includes('FOR UPDATE')) {
          const previous = lock;
          lock = new Promise((resolve) => { unlock = resolve; });
          await previous;
          return { rows: [{ max_total_exposure: 100, minimum_available_margin: 10,
            max_concurrent_positions: 2, daily_loss_limit: 20, daily_trade_limit: 5 }] };
        }
        if (sql.includes('SELECT symbol')) return { rows: [...committed] };
        if (sql.includes('COUNT(*)')) return { rows: [{ total: committed.length }] };
        if (sql === 'COMMIT') committed.push(...pending);
        if (sql === 'COMMIT' || sql === 'ROLLBACK') unlock?.();
        if (sql === 'reserve') pending.push({ symbol: 'BTCUSDT', notional_usdt: 60, leverage: 2, execution_status: 'EXECUTING' });
        return { rows: [] };
      },
    };
  };
  const evidence = { positions: [], availableMargin: 200, dailyPnl: 0, observedAt: Date.now() };
  const reserve = (symbol) => policy.withLiveRiskReservation(7, {
    ...evidence, order: { symbol, notional: 60, margin: 30 },
  }, (client) => client.query('reserve'));
  const results = await Promise.allSettled([reserve('BTCUSDT'), reserve('ETHUSDT')]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'LIVE_ACCOUNT_RISK_LIMIT');
  assert.equal(committed.length, 1);
});

test('daily limits, margin, stale evidence, and duplicate positions fail closed', () => {
  const limits = { maxTotalExposure: 200, minimumAvailableMargin: 20, maxConcurrentPositions: 2,
    dailyLossLimit: 10, dailyTradeLimit: 3, protectionFailureLocked: false };
  const now = Date.now();
  const evidence = { positions: [], reservations: [], availableMargin: 100, dailyPnl: 0,
    dailyTrades: 0, observedAt: now, order: { symbol: 'BTCUSDT', notional: 60, margin: 30 } };
  assert.doesNotThrow(() => policy.assertLiveAccountRisk(limits, evidence, now));
  for (const change of [{ dailyPnl: -10 }, { dailyTrades: 3 }, { availableMargin: 49 },
    { observedAt: now - 5001 }, { positions: [{ symbol: 'BTCUSDT', notional: 10 }] }]) {
    assert.throws(() => policy.assertLiveAccountRisk(limits, { ...evidence, ...change }, now), { status: 409 });
  }
});

test('Live recovery requires explicit approval independent of the entry kill switch', () => {
  const env = { BINANCE_FUTURES_LIVE_TRADING_APPROVED: 'true', BINANCE_FUTURES_LIVE_TRADING_ENABLED: 'true',
    SMARTEXIT_LIVE_PROTECTION_RECONCILIATION_ENABLED: 'true', SMARTEXIT_LIVE_KILL_SWITCH: 'true' };
  assert.equal(policy.isLiveProtectionReconciliationEnabled(env), true);
  for (const flag of Object.keys(env).filter((key) => !key.endsWith('KILL_SWITCH'))) {
    assert.equal(policy.isLiveProtectionReconciliationEnabled({ ...env, [flag]: 'false' }), false);
  }
});
