import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const sourcePath = path.join(directory, 'binance-demo-preflight.ts');
const source = fs.readFileSync(sourcePath, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const sourceModule = new Module(sourcePath);
sourceModule.filename = sourcePath;
sourceModule.paths = Module._nodeModulePaths(directory);
sourceModule._compile(compiled.outputText, sourcePath);
const { assertBinanceDemoOnly, inspectBinanceDemoReadiness } = sourceModule.exports;

const demoUrl = 'https://demo-fapi.binance.com';

function fakeAdapter(overrides = {}) {
  const calls = [];
  const adapter = {
    environment: 'DEMO',
    baseUrl: demoUrl,
    async request(method, endpoint, parameters) {
      calls.push({ kind: 'signed', method, endpoint, parameters });
      if (endpoint === '/fapi/v3/account') return { canTrade: true, totalWalletBalance: '10000.00', availableBalance: '9500.00' };
      if (endpoint === '/fapi/v1/accountConfig') return { canTrade: true, dualSidePosition: false };
      if (endpoint === '/fapi/v1/positionSide/dual') return { dualSidePosition: false };
      if (endpoint === '/fapi/v1/income') return [];
      if (endpoint === '/fapi/v3/positionRisk') return [];
      if (endpoint === '/fapi/v1/openOrders') return [];
      if (endpoint === '/fapi/v1/openAlgoOrders') return [];
      throw new Error(`Unexpected signed request: ${endpoint}`);
    },
    async publicRequest(endpoint) {
      calls.push({ kind: 'public', method: 'GET', endpoint });
      if (endpoint === '/fapi/v1/exchangeInfo') return {
        symbols: [{
          symbol: 'BTCUSDT',
          status: 'TRADING',
          contractType: 'PERPETUAL',
          quoteAsset: 'USDT',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.10', minPrice: '0.10', maxPrice: '1000000.00' },
            { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100.000', stepSize: '0.001' },
            { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', maxQty: '50.000', stepSize: '0.001' },
            { filterType: 'MIN_NOTIONAL', notional: '5.0', applyToMarket: true },
          ],
        }],
      };
      if (endpoint === '/fapi/v1/premiumIndex?symbol=BTCUSDT') return { markPrice: '50000.00' };
      throw new Error(`Unexpected public request: ${endpoint}`);
    },
    ...overrides,
  };
  return { adapter, calls };
}

test('read-only Demo preflight checks permissions, One-way mode and symbol filters', async () => {
  const { adapter, calls } = fakeAdapter();
  const result = await inspectBinanceDemoReadiness(adapter, {
    environment: 'DEMO', symbol: 'BTCUSDT', quantity: '0.001',
  });
  assert.equal(result.ready, true);
  assert.equal(result.ordersPlaced, false);
  assert.equal(result.endpoint, demoUrl);
  assert.equal(result.minimumNotionalUsdt, '5.0');
  assert.deepEqual(result.dailyIncome, {
    rowsCount: 0,
    pagesFetched: 1,
    realizedPnlUsdt: 0,
    commissionUsdt: 0,
    fundingFeeUsdt: 0,
    netRealizedUsdt: 0,
    dailyLossLimitUsdt: 500,
    withinDailyLossLimit: true,
  });
  assert.deepEqual(calls.map(({ method, endpoint }) => [method, endpoint]), [
    ['GET', '/fapi/v3/account'],
    ['GET', '/fapi/v1/positionSide/dual'],
    ['GET', '/fapi/v1/exchangeInfo'],
    ['GET', '/fapi/v1/premiumIndex?symbol=BTCUSDT'],
    ['GET', '/fapi/v1/income'],
    ['GET', '/fapi/v3/positionRisk'],
    ['GET', '/fapi/v1/openOrders'],
    ['GET', '/fapi/v1/openAlgoOrders'],
  ]);
  assert.equal(calls.some(({ endpoint }) => /\/order\b|leverage/i.test(endpoint)), false);
});

test('read-only Demo preflight accepts real /fapi/v3/account payload without canTrade field', async () => {
  const { adapter } = fakeAdapter({
    async request(method, endpoint) {
      if (endpoint === '/fapi/v3/account') {
        return { totalWalletBalance: '10000.00', availableBalance: '9800.00', totalUnrealizedProfit: '0.00' };
      }
      if (endpoint === '/fapi/v1/accountConfig') return { canTrade: true, dualSidePosition: false };
      if (endpoint === '/fapi/v1/positionSide/dual') return { dualSidePosition: false };
      if (endpoint === '/fapi/v1/income') return [];
      if (endpoint === '/fapi/v3/positionRisk') return [];
      if (endpoint === '/fapi/v1/openOrders') return [];
      if (endpoint === '/fapi/v1/openAlgoOrders') return [];
      throw new Error(`Unexpected signed request: ${method} ${endpoint}`);
    },
  });
  const result = await inspectBinanceDemoReadiness(adapter, {
    environment: 'DEMO', symbol: 'BTCUSDT', quantity: '0.001',
  });
  assert.equal(result.ready, true);
  assert.equal(result.permissions.canTrade, true);
  assert.equal(result.account.availableBalance, '9800.00');
});

test('preflight rejects LIVE before making any exchange request', async () => {
  const { adapter, calls } = fakeAdapter();
  assert.throws(() => assertBinanceDemoOnly('LIVE'), /DEMO only/);
  await assert.rejects(
    inspectBinanceDemoReadiness(adapter, {
      environment: 'LIVE', symbol: 'BTCUSDT', quantity: '0.001',
    }),
    /DEMO only/,
  );
  assert.equal(calls.length, 0);
});

test('preflight rejects a non-Demo adapter before contacting it', async () => {
  const { adapter, calls } = fakeAdapter({ baseUrl: 'https://fapi.binance.com' });
  await assert.rejects(
    inspectBinanceDemoReadiness(adapter, { symbol: 'BTCUSDT', quantity: '0.001' }),
    /fixed Binance Futures Demo endpoint/,
  );
  assert.equal(calls.length, 0);
});

test('preflight reports disabled account permission and Hedge Mode as not ready', async () => {
  const { adapter } = fakeAdapter({
    async request(_method, endpoint) {
      if (endpoint === '/fapi/v3/account') return { canTrade: false };
      if (endpoint === '/fapi/v1/positionSide/dual') return { dualSidePosition: true };
      if (endpoint === '/fapi/v1/income') return [];
      throw new Error(`Unexpected signed request: ${endpoint}`);
    },
  });
  const result = await inspectBinanceDemoReadiness(adapter, {
    symbol: 'BTCUSDT', quantity: '0.001',
  });
  assert.equal(result.checks.accountCanTrade, false);
  assert.equal(result.checks.oneWayPositionMode, false);
  assert.equal(result.ready, false);
});

test('preflight rejects quantities that violate exchange steps or minimum notional', async () => {
  const { adapter } = fakeAdapter();
  const offStep = await inspectBinanceDemoReadiness(adapter, {
    symbol: 'BTCUSDT', quantity: '0.0015',
  });
  assert.equal(offStep.checks.quantityFitsLotSize, false);
  assert.equal(offStep.checks.quantityFitsMarketLotSize, false);
  assert.equal(offStep.ready, false);

  const tooSmall = await inspectBinanceDemoReadiness(adapter, {
    symbol: 'BTCUSDT', quantity: '0.001',
  });
  const publicRequest = adapter.publicRequest.bind(adapter);
  adapter.publicRequest = async (endpoint) => endpoint.includes('premiumIndex')
    ? { markPrice: '1000.00' }
    : publicRequest(endpoint);
  const underMinimum = await inspectBinanceDemoReadiness(adapter, {
    symbol: 'BTCUSDT', quantity: '0.001',
  });
  assert.equal(tooSmall.checks.notionalSufficient, true);
  assert.equal(underMinimum.notionalUsdt, '1');
  assert.equal(underMinimum.checks.notionalSufficient, false);
  assert.equal(underMinimum.ready, false);
});

test('preflight reports unavailable symbols and never requests mark data for them', async () => {
  const { adapter, calls } = fakeAdapter();
  const result = await inspectBinanceDemoReadiness(adapter, {
    symbol: 'NOTUSDT', quantity: '1',
  });
  assert.equal(result.checks.usdtPerpetualTrading, false);
  assert.equal(result.ready, false);
  assert.equal(calls.some(({ endpoint }) => endpoint.includes('premiumIndex')), false);
});

test('preflight paginates /fapi/v1/income, dedupes tranId, and enforces daily-loss limit', async () => {
  const now = new Date();
  const baseTime = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 1, 0, 0);
  const page1 = Array.from({ length: 1000 }, (_, i) => ({
    tranId: i + 1,
    incomeType: i === 0 ? 'REALIZED_PNL' : 'TRANSFER',
    income: i === 0 ? '-120.50' : '500.00',
    time: baseTime + i,
  }));
  const page2 = [
    { tranId: 1000, incomeType: 'TRANSFER', income: '500.00', time: baseTime + 999 },
    { tranId: 1001, incomeType: 'COMMISSION', income: '-4.50', time: baseTime + 1000 },
    { tranId: 1002, incomeType: 'FUNDING_FEE', income: '2.00', time: baseTime + 1001 },
  ];
  const incomeCalls = [];
  const { adapter } = fakeAdapter({
    async request(_method, endpoint, parameters) {
      if (endpoint === '/fapi/v3/account') return { canTrade: true, totalWalletBalance: '10000.00' };
      if (endpoint === '/fapi/v1/positionSide/dual') return { dualSidePosition: false };
      if (endpoint === '/fapi/v1/income') {
        incomeCalls.push(parameters);
        return incomeCalls.length === 1 ? page1 : page2;
      }
      throw new Error(`Unexpected signed request: ${endpoint}`);
    },
  });

  const ok = await inspectBinanceDemoReadiness(adapter, { symbol: 'BTCUSDT', quantity: '0.001' });
  assert.equal(incomeCalls.length, 2);
  assert.equal(incomeCalls[1].startTime, String(baseTime + 999 + 1));
  assert.deepEqual(ok.dailyIncome, {
    rowsCount: 1002,
    pagesFetched: 2,
    realizedPnlUsdt: -120.5,
    commissionUsdt: -4.5,
    fundingFeeUsdt: 2,
    netRealizedUsdt: -123,
    dailyLossLimitUsdt: 500,
    withinDailyLossLimit: true,
  });
  assert.equal(ok.ready, true);

  const { adapter: breachedAdapter } = fakeAdapter({
    async request(_method, endpoint) {
      if (endpoint === '/fapi/v3/account') return { canTrade: true, totalWalletBalance: '1000.00' };
      if (endpoint === '/fapi/v1/positionSide/dual') return { dualSidePosition: false };
      if (endpoint === '/fapi/v1/income') {
        return [{ tranId: 9001, incomeType: 'REALIZED_PNL', income: '-60.00', time: baseTime }];
      }
      throw new Error(`Unexpected signed request: ${endpoint}`);
    },
  });
  const breached = await inspectBinanceDemoReadiness(breachedAdapter, { symbol: 'BTCUSDT', quantity: '0.001' });
  assert.equal(breached.dailyIncome.dailyLossLimitUsdt, 50);
  assert.equal(breached.dailyIncome.withinDailyLossLimit, false);
  assert.equal(breached.checks.withinDailyLossLimit, false);
  assert.equal(breached.ready, false);
});
