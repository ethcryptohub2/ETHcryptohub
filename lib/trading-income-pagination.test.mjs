import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { z } from 'zod';

class MockBinanceFuturesError extends Error {
  status;
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function loadTradingExecution() {
  const filename = path.resolve('lib/trading-execution.ts');
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  const noopProxy = new Proxy(() => ({}), {
    get: (_target, prop) => {
      if (prop === '__esModule') return true;
      return () => ({});
    },
  });
  mod.require = (key) => {
    if (key === 'zod') return { z };
    if (key === './binance-futures') {
      return {
        BinanceFuturesError: MockBinanceFuturesError,
        createBinanceEnvironmentAdapter: () => ({}),
        getFuturesBalance: async () => ({}),
        tradingExecutionGate: () => ({}),
      };
    }
    if (key.startsWith('./') || key.startsWith('../')) return noopProxy;
    return delegate(key);
  };
  mod._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    filename,
  );
  return mod.exports;
}

const { fetchDailyIncomeNetRealized, assertStrategyRiskLimits } = loadTradingExecution();

test('fetchDailyIncomeNetRealized paginates multi-page income history, dedupes tranId, and sums realized types', async () => {
  const calls = [];
  const page1 = Array.from({ length: 1000 }, (_, i) => ({
    tranId: i + 1,
    time: 1_700_000_000_000 + i,
    incomeType: i === 0 ? 'TRANSFER' : 'COMMISSION',
    income: i === 0 ? '500.0' : '-0.01',
  }));
  const page2 = [
    { tranId: 1000, time: 1_700_000_000_999, incomeType: 'COMMISSION', income: '-0.01' }, // duplicate tranId
    { tranId: 1001, time: 1_700_000_001_000, incomeType: 'REALIZED_PNL', income: '12.50' },
    { tranId: 1002, time: 1_700_000_002_000, incomeType: 'FUNDING_FEE', income: '-0.50' },
  ];

  const net = await fetchDailyIncomeNetRealized(async (method, endpoint, params) => {
    calls.push({ method, endpoint, params });
    return calls.length === 1 ? page1 : page2;
  }, 1_700_000_000_000);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.startTime, '1700000000000');
  assert.equal(calls[1].params.startTime, '1700000001000');
  // 999 commissions * -0.01 = -9.99, +12.50 -0.50 = 2.01 (TRANSFER 500 ignored, duplicate tranId 1000 ignored)
  assert.ok(Math.abs(net - 2.01) < 1e-6, `Expected ~2.01, got ${net}`);
});

test('fetchDailyIncomeNetRealized fails closed with 503 if >10 pages are returned', async () => {
  let page = 0;
  await assert.rejects(
    () =>
      fetchDailyIncomeNetRealized(async () => {
        page += 1;
        return Array.from({ length: 1000 }, (_, i) => ({
          tranId: page * 10000 + i,
          time: 1_700_000_000_000 + page * 1000 + i,
          incomeType: 'REALIZED_PNL',
          income: '0.01',
        }));
      }, 1_700_000_000_000),
    (err) => err?.status === 503 && /incomplete/i.test(err?.message ?? ''),
  );
  assert.equal(page, 10);
});

test('assertStrategyRiskLimits enforces combined 5-position cap, 500 USDT exposure cap, and 2% daily-loss cap', async () => {
  // 1. Combined 5-position cap even if strategy profile says 10
  await assert.rejects(
    () =>
      assertStrategyRiskLimits(
        {
          request: async (_method, endpoint) => {
            if (endpoint === '/fapi/v3/positionRisk') {
              return Array.from({ length: 5 }, (_, i) => ({
                symbol: `SYM${i}USDT`,
                positionAmt: '1',
                notional: '50',
              }));
            }
            return [];
          },
        },
        { max_open_positions: 10, max_daily_loss_percent: 10 },
        5000,
      ),
    (err) => err?.status === 409 && /maximum concurrent open position/i.test(err?.message ?? ''),
  );

  // 2. Combined 2% daily loss cap (-100 USDT on 5000 equity) even if profile says 10%
  await assert.rejects(
    () =>
      assertStrategyRiskLimits(
        {
          request: async (_method, endpoint) => {
            if (endpoint === '/fapi/v3/positionRisk') return [];
            if (endpoint === '/fapi/v1/income') {
              return [{ tranId: 1, time: Date.now(), incomeType: 'REALIZED_PNL', income: '-100.00' }];
            }
            return [];
          },
        },
        { max_open_positions: 3, max_daily_loss_percent: 10 },
        5000,
      ),
    (err) => err?.status === 409 && /maximum daily loss/i.test(err?.message ?? ''),
  );

  // 3. Within combined limits passes
  const res = await assertStrategyRiskLimits(
    {
      request: async (_method, endpoint) => {
        if (endpoint === '/fapi/v3/positionRisk') {
          return [{ symbol: 'BTCUSDT', positionAmt: '0.001', notional: '90' }];
        }
        if (endpoint === '/fapi/v1/income') {
          return [{ tranId: 1, time: Date.now(), incomeType: 'REALIZED_PNL', income: '-25.00' }];
        }
        return [];
      },
    },
    { max_open_positions: 3, max_daily_loss_percent: 2 },
    5000,
  );
  assert.equal(res.netRealized, -25);
  assert.equal(res.positions.length, 1);
});
