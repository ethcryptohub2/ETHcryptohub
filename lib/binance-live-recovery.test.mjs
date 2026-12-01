import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function load(name, stubs = {}) {
  const filename = path.resolve('lib', name);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = (key) => Object.hasOwn(stubs, key) ? stubs[key] : original(key);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return mod.exports;
}

async function runRecovery(partial) {
  const db = [];
  const calls = [];
  const installed = [];
  const execution = { id: '71', user_id: 7, strategy: 'STANDARD', symbol: 'BTCUSDT', side: 'LONG',
    execution_status: 'EXECUTING', client_order_id: 'existing-order', quantity: '0.1',
    stop_loss: '90', tp1_price: '110', tp2_price: '120', tp3_price: '130',
    ...(partial ? { sl_client_algo_id: 'stop', tp_client_algo_id: 'tp3', trailing_client_algo_id: 'trailing' } : {}) };
  const engine = load('trading-execution.ts', {
    './binance-futures': {
      BinanceFuturesError: Error,
      async createBinanceEnvironmentAdapter(user, environment) {
        assert.equal(user, 7);
        assert.equal(environment, 'LIVE');
        return { async publicRequest(endpoint) {
          if (endpoint.includes('premiumIndex')) return { markPrice: '100', time: Date.now() };
          return { symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT',
            filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.1' }] }] };
        }, async request(method, endpoint, params) {
          calls.push({ method, endpoint, params });
          assert.equal(method, 'GET');
          if (endpoint === '/fapi/v1/order') return { orderId: 10, status: partial ? 'CANCELED' : 'FILLED',
            executedQty: partial ? '0.04' : '0.1', avgPrice: '100' };
          if (endpoint === '/fapi/v3/positionRisk') return [{ symbol: 'BTCUSDT', positionAmt: partial ? '0.04' : '0' }];
          throw new Error('Unexpected request');
        } };
      },
    },
    './live-trading-access': { isLiveProtectionReconciliationEnabled: () => true },
    './db': { async query(sql, values) {
      db.push({ sql, values });
      return { rows: sql.startsWith('    SELECT') ? [execution] : [{ id: execution.id }] };
    } },
    './binance-algo-orders': {},
    './binance-protection-lifecycle': {
      getTrailingActivationPrice: () => '110',
      async cancelProtectionAfterFlat(protection, symbol, ids) {
        assert.deepEqual(ids, []);
        assert.equal((await protection.getPosition(symbol)).amount, '0');
      },
    },
    './strategy-routing': {},
    './strategy-management': { assertStrategySchemaReady: async () => undefined },
    './execution-lifecycle': {
      createCustomerExecutionLifecycle() {
        return { async protectOpenedPosition(scope, trade) { installed.push({ scope, trade }); } };
      },
    },
    './adaptive-protection': {},
    './notifications': {},
  });
  const result = await engine.reconcileBinanceLiveProtection();
  return { result, db, calls, installed };
}

test('Live restart recovery claims only Live rows, checks flat, and never resubmits entry', async () => {
  const { result, db, calls } = await runRecovery(false);
  assert.deepEqual(result, {
    processed: 1, results: [{ id: '71', status: 'CLOSED' }],
  });
  assert.match(db[0].sql, /environment = \$2/);
  assert.deepEqual(db[0].values, [10, 'LIVE']);
  assert.match(db[1].sql, /environment = \$5/);
  assert.equal(db[1].values[4], 'LIVE');
  assert.equal(calls[0].params.origClientOrderId, 'existing-order');
  assert.equal(calls.filter(({ method }) => method !== 'GET').length, 0);
});

test('Live restart recovers a canceled partial fill and protects only the matching residual quantity', async () => {
  const { result, db, calls, installed } = await runRecovery(true);
  assert.deepEqual(result.results, [{ id: '71', status: 'PROTECTED' }]);
  assert.deepEqual(db.find(({ sql }) => sql.includes('actual_fill_price =')).values.slice(5), ['0.04', '100', '10']);
  assert.equal(installed[0].scope.environment, 'LIVE');
  assert.equal(installed[0].trade.quantity, '0.04');
  assert.ok(calls.every(({ method }) => method === 'GET'));
});
