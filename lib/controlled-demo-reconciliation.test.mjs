import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateControlledDemoScope,
  buildControlledDemoSelection,
  resolveControlledDemoExit,
  validateControlledDemoFills,
  rehearseControlledDemoUpdates,
  controlledFunding,
  prepareControlledDemoWriteReview,
} from './controlled-demo-reconciliation.ts';

const testFill = { id: '1', orderId: '10', symbol: 'BTCUSDT', side: 'BUY', time: 100,
  quantity: '0.3', price: '100', realizedPnl: '0', commission: '0.01', commissionAsset: 'USDT' };
const rehearsal = { executionId: '101', symbol: 'BTCUSDT', entryOrderId: '10', exitOrderId: '20',
  entrySide: 'BUY', entry: [testFill],
  exit: [{ ...testFill, id: '2', orderId: '20', side: 'SELL', time: 200 }],
  algos: [{ algoId: '11', actualOrderId: '20', symbol: 'BTCUSDT', side: 'SELL' }], funding: null };
const locked = { id: '101', symbol: 'BTCUSDT', side: 'LONG', entry: '10', exit: null, sl: null, tp: null, trailing: '11' };

test('write review binds exactly five execution IDs, customer, and evidence without persisting', () => {
  const batch = Array.from({ length: 5 }, (_, index) => {
    const entryOrderId = String(10 + index * 100), exitOrderId = String(20 + index * 100);
    return { ...rehearsal, executionId: String(101 + index), entryOrderId, exitOrderId,
      entry: [{ ...rehearsal.entry[0], orderId: entryOrderId }],
      exit: [{ ...rehearsal.exit[0], orderId: exitOrderId }],
      algos: [{ ...rehearsal.algos[0], actualOrderId: exitOrderId }] };
  });
  const review = prepareControlledDemoWriteReview(1, batch);
  assert.equal(review.persisted, false);
  assert.equal(review.fundingUnknown, 5);
  assert.match(review.digest, /^[0-9a-f]{64}$/);
  assert.equal(prepareControlledDemoWriteReview(1, [...batch].reverse()).digest, review.digest);
  assert.notEqual(prepareControlledDemoWriteReview(2, batch).digest, review.digest);
  assert.throws(() => prepareControlledDemoWriteReview(1, batch.slice(1)), /five distinct/);
  assert.throws(() => prepareControlledDemoWriteReview(1, [...batch.slice(0, 4), { ...batch[0], executionId: '110' }]), /reuse an exchange order/);
});

test('rehearsal locks in deterministic order, uses an idempotent update, and always rolls back', async () => {
  const statements = [];
  const client = { query: async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('FOR UPDATE')) return { rows: [locked], rowCount: 1 };
    return { rows: [], rowCount: sql.includes('IS DISTINCT FROM') ? 1 : 0 };
  } };
  assert.deepEqual(await rehearseControlledDemoUpdates(client, 1, [rehearsal]),
    { selected: 1, changed: 1, persisted: false });
  assert.equal(statements[0].sql, 'BEGIN');
  assert.match(statements[2].sql, /pg_advisory_xact_lock/);
  assert.match(statements[3].sql, /ORDER BY id FOR UPDATE/);
  assert.equal(statements.find(({ sql }) => sql.includes('IS DISTINCT FROM')).values[4], null);
  assert.equal(statements.at(-1).sql, 'ROLLBACK');
  assert.equal(statements.some(({ sql }) => sql === 'COMMIT'), false);
});

test('rejects a conflicting order and rolls back after a failed update', async () => {
  for (const conflict of [false, true]) {
    const statements = [];
    const client = { query: async (sql) => {
      statements.push(sql);
      if (sql.includes('FOR UPDATE')) return { rows: [conflict ? { ...locked, exit: '99' } : locked], rowCount: 1 };
      if (sql.includes('UPDATE public')) throw new Error('injected write failure');
      return { rows: [], rowCount: 0 };
    } };
    await assert.rejects(rehearseControlledDemoUpdates(client, 1, [rehearsal]),
      conflict ? /ownership/ : /injected write failure/);
    assert.equal(statements.at(-1), 'ROLLBACK');
  }
});

test('funding needs explicit execution ownership and rejects duplicate records', () => {
  const scope = { executionId: '101', userId: 1, symbol: 'BTCUSDT', opened: 100, closed: 200 };
  const record = { ...scope, transactionId: '1', asset: 'USDT', time: 150, amount: '-0.005' };
  assert.equal(controlledFunding(scope, []), null);
  assert.deepEqual(controlledFunding(scope, [record]), ['-0.005']);
  assert.throws(() => controlledFunding(scope, [{ ...record, executionId: '102' }]), /ownership/);
  assert.throws(() => controlledFunding(scope, [record, record]), /ambiguous/);
});

test('isolated PostgreSQL locks the batch, replays without changes, and restores all five rows', {
  skip: process.env.SMARTEXIT_CONTROLLED_PG_FIXTURE !== 'true',
}, async () => {
  const { Client } = await import('pg');
  const config = { host: '127.0.0.1', port: 53421, database: 'smartexit_controlled_fixture', user: 'smartexit_fixture' };
  const primary = new Client(config);
  const rival = new Client(config);
  await primary.connect();
  await rival.connect();
  try {
    await primary.query(`CREATE TABLE public.trade_executions (
      id bigint PRIMARY KEY, user_id integer, symbol varchar, side varchar, exchange varchar,
      environment varchar, execution_status varchar, closed_at timestamptz, binance_order_id varchar,
      exit_order_id varchar, sl_order_id varchar, tp_order_id varchar, trailing_order_id varchar,
      exit_reason varchar, actual_fill_price numeric(30,12), exit_fill_price numeric(30,12),
      realized_pnl numeric(30,12), commission_usdt numeric(30,12), funding_fee_usdt numeric(30,12), net_realized_pnl numeric(30,12)
    )`);
    const batch = Array.from({ length: 5 }, (_, i) => {
      const offset = i * 100;
      return { ...rehearsal, executionId: String(101 + i), entryOrderId: String(10 + offset), exitOrderId: String(20 + offset),
        entry: [{ ...testFill, orderId: String(10 + offset), id: String(1 + offset) }],
        exit: [{ ...rehearsal.exit[0], orderId: String(20 + offset), id: String(2 + offset) }],
        algos: [{ ...rehearsal.algos[0], algoId: String(11 + offset), actualOrderId: String(20 + offset) }] };
    });
    for (const item of batch) {
      await primary.query(`INSERT INTO public.trade_executions
        (id,user_id,symbol,side,exchange,environment,execution_status,closed_at,binance_order_id,trailing_order_id)
        VALUES ($1,1,'BTCUSDT','LONG','BINANCE','DEMO','CLOSED',NOW(),$2,$3)`,
      [item.executionId, item.entryOrderId, item.algos[0].algoId]);
    }
    let lockVerified = false;
    await rival.query("SET lock_timeout = '150ms'");
    const client = { query: async (sql, values) => {
      const result = await primary.query(sql, values);
      if (sql.includes('FOR UPDATE')) {
        await assert.rejects(rival.query('UPDATE public.trade_executions SET exit_order_id = $1 WHERE id = 101', ['999']),
          (error) => error.code === '55P03');
        lockVerified = true;
      }
      if (sql.includes('IS DISTINCT FROM')) assert.equal((await primary.query(sql, values)).rowCount, 0);
      return result;
    } };
    assert.deepEqual(await rehearseControlledDemoUpdates(client, 1, batch), { selected: 5, changed: 5, persisted: false });
    assert.equal(lockVerified, true);
    assert.equal((await primary.query('SELECT COUNT(*)::int AS count FROM public.trade_executions WHERE exit_order_id IS NOT NULL')).rows[0].count, 0);
    await assert.rejects(rehearseControlledDemoUpdates(primary, 1, [...batch.slice(0, 4), { ...batch[4], exit: [] }]), /completeness/);
    assert.equal((await primary.query('SELECT COUNT(*)::int AS count FROM public.trade_executions WHERE exit_order_id IS NOT NULL')).rows[0].count, 0);
  } finally {
    await Promise.all([primary.end(), rival.end()]);
  }
});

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
