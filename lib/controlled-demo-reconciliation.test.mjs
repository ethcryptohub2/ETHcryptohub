import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateControlledDemoScope,
  buildControlledDemoSelection,
  resolveControlledDemoExit,
  validateControlledDemoFills,
} from './controlled-demo-reconciliation.ts';

test('requires exact complete fill quantities and USDT commission', () => {
  const entry = { id: '1', orderId: '10', symbol: 'BTCUSDT', side: 'BUY', time: 100,
    quantity: '0.3', price: '100', realizedPnl: '0', commission: '0.01', commissionAsset: 'USDT' };
  const exit = { ...entry, id: '2', orderId: '20', side: 'SELL', time: 200, quantity: '0.1' };
  const last = { ...exit, id: '3', quantity: '0.2' };
  const input = { symbol: 'BTCUSDT', entryOrderId: '10', exitOrderId: '20', entrySide: 'BUY',
    entry: [entry], exit: [exit, last] };
  assert.equal(validateControlledDemoFills(input), true);
  for (const change of [{ quantity: '0.19' }, { id: '2' }, { commissionAsset: 'BNB' },
    { orderId: '21' }, { time: 99 }, { realizedPnl: '' }]) {
    assert.equal(validateControlledDemoFills({ ...input, exit: [exit, { ...last, ...change }] }), false);
  }
});

test('links a missing stored exit ID to an exact Binance Algo child order', () => {
  const input = {
    symbol: 'BTCUSDT', exitSide: 'SELL', entryOrderId: '10', storedExitOrderId: null,
    links: [{ kind: 'TRAILING', algoId: '11' }],
    evidence: [{ algoId: '11', actualOrderId: '12', symbol: 'BTCUSDT', side: 'SELL' }],
  };
  assert.deepEqual(resolveControlledDemoExit(input), { kind: 'TRAILING', orderId: '12' });
  assert.equal(resolveControlledDemoExit({ ...input, storedExitOrderId: '13' }), null);
  assert.equal(resolveControlledDemoExit({ ...input, exitSide: 'BUY' }), null);
  assert.equal(resolveControlledDemoExit({ ...input, symbol: 'ETHUSDT' }), null);
  assert.equal(resolveControlledDemoExit({ ...input, entryOrderId: '12' }), null);
  assert.equal(resolveControlledDemoExit({
    ...input, links: [...input.links, { kind: 'TP', algoId: '11' }],
  }), null);
});

test('accepts one user and five executions', () => {
  assert.deepEqual(
    validateControlledDemoScope({
      userId: 1,
      maxExecutions: 5,
    }),
    { userId: 1, maxExecutions: 5 },
  );
});

for (const value of [0, -1, 6, 100, 1.5, '5', null, undefined, NaN, Infinity]) {
  test(`rejects invalid execution limit: ${String(value)}`, () => {
    assert.throws(() =>
      validateControlledDemoScope({
        userId: 1,
        maxExecutions: value,
      }),
    );
  });
}

for (const value of [0, -1, 1.5, '1', null, undefined, NaN, Infinity]) {
  test(`rejects invalid user ID: ${String(value)}`, () => {
    assert.throws(() =>
      validateControlledDemoScope({
        userId: value,
        maxExecutions: 5,
      }),
    );
  });
}

test('rejects missing scope', () => {
  assert.throws(() => validateControlledDemoScope(null));
});

test('selection is restricted to a single user', () => {
  const result = buildControlledDemoSelection({
    userId: 7,
    maxExecutions: 3,
  });

  assert.deepEqual(result.values, [7, 3]);
  assert.match(result.text, /e\.user_id = \$1/);
  assert.match(result.text, /LIMIT \$2/);
});

test('selection excludes LIVE and non-Binance executions', () => {
  const { text } = buildControlledDemoSelection({
    userId: 1,
    maxExecutions: 5,
  });

  assert.match(text, /e\.environment = 'DEMO'/);
  assert.match(text, /e\.exchange = 'BINANCE'/);
  assert.doesNotMatch(text, /environment = 'LIVE'/);
});

test('selection excludes active executions', () => {
  const { text } = buildControlledDemoSelection({
    userId: 1,
    maxExecutions: 5,
  });

  assert.match(text, /execution_status = 'CLOSED'/);
  assert.match(text, /closed_at IS NOT NULL/);
});

test('selection requires confirmed Demo credentials', () => {
  const { text } = buildControlledDemoSelection({
    userId: 1,
    maxExecutions: 5,
  });

  assert.match(text, /environment_confirmed = true/);
  assert.match(text, /c\.user_id = e\.user_id/);
});

test('selection requires an entry order ID', () => {
  const { text } = buildControlledDemoSelection({
    userId: 1,
    maxExecutions: 5,
  });

  assert.match(text, /binance_order_id IS NOT NULL/);
});

test('selection contains no database mutation', () => {
  const { text } = buildControlledDemoSelection({
    userId: 1,
    maxExecutions: 5,
  });

  assert.doesNotMatch(
    text,
    /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/i,
  );
});
