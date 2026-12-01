import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdvisorySupervisor } from './ai/supervisor.ts';

const trade = { kind: 'TRADE', environment: 'DEMO', position: 'OPEN', verifiedStop: false,
  trailingExit: false, recordedTp1: false, verifiedFill: false, verifiedFinancials: false };

test('all four advisory roles work offline', async () => {
  const inspect = createAdvisorySupervisor();
  const results = await Promise.all([
    inspect(trade), inspect({ ...trade, position: 'CLOSED' }),
    inspect({ kind: 'STRATEGY_REVIEW', environment: 'DEMO', verifiedTrades: 3, minimumSample: 20 }),
    inspect({ kind: 'WORKER_HEALTH', environment: 'DEMO', heartbeatMs: 0, nowMs: 100, maxAgeMs: 20 }),
  ]);
  assert.deepEqual(results.map(({ findings }) => findings[0].role),
    ['TRADE_GUARDIAN', 'FINANCIAL_AUDITOR', 'STRATEGY_ANALYST', 'SYSTEM_MONITOR']);
  assert.ok(results.every(({ explanation }) => explanation === null));
});

test('provider opt-in is Demo-only and model receives only allowed finding codes', async () => {
  let calls = 0;
  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => true,
    gateway: { analyze: async (payload, validate) => {
      calls++;
      assert.deepEqual(JSON.parse(payload), { kind: 'TRADE', findings: [{ role: 'TRADE_GUARDIAN', code: 'STOP_UNVERIFIED' }] });
      return { status: 'OK', value: validate('Check exchange protection.') };
    } },
  });
  assert.equal((await inspect({ ...trade, environment: 'LIVE' })).explanation, null);
  assert.equal((await inspect({ ...trade, rawSecret: 'fixture-should-not-be-sent' })).explanation, 'Check exchange protection.');
  assert.equal(calls, 1);
});

test('batch1 provider exception preserves offline findings', async () => {
  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => true,
    gateway: {
      analyze: async () => {
        throw new Error('Mock provider unavailable');
      },
    },
  });
  const result = await inspect(trade);
  assert.equal(result.explanation, null);
  assert.equal(result.findings[0].code, 'STOP_UNVERIFIED');
});

test('batch1 invalid heartbeat fails closed', async () => {
  const inspect = createAdvisorySupervisor();
  for (const [heartbeatMs, maxAgeMs] of [
    [-1, 90],
    [100, 0],
    [100, -1],
    [200, 90],
    [null, 90],
  ]) {
    const result = await inspect({
      kind: 'WORKER_HEALTH',
      environment: 'DEMO',
      heartbeatMs,
      nowMs: 100,
      maxAgeMs,
    });
    assert.equal(
      result.findings[0].code,
      'WORKER_HEARTBEAT_STALE'
    );
  }
});

test('batch1 healthy heartbeat produces no warning', async () => {
  const inspect = createAdvisorySupervisor();
  const result = await inspect({
    kind: 'WORKER_HEALTH',
    environment: 'DEMO',
    heartbeatMs: 90,
    nowMs: 100,
    maxAgeMs: 20,
  });
  assert.deepEqual(result.findings, []);
});

test('batch1 protected trade has no stop warning', async () => {
  const inspect = createAdvisorySupervisor();
  const result = await inspect({
    ...trade,
    verifiedStop: true,
  });
  assert.deepEqual(result.findings, []);
});

test('bounded signal and report events produce offline advisory findings', async () => {
  const inspect = createAdvisorySupervisor();
  const results = await Promise.all([
    inspect({
      kind: 'MARKET_SIGNAL_REVIEW',
      environment: 'DEMO',
      signalCount: 2,
      staleSignalCount: 1,
      minimumSample: 5,
    }),
    inspect({
      kind: 'TRADE_LIFECYCLE_REVIEW',
      environment: 'DEMO',
      anomalousPositions: 2,
      minimumAnomalies: 0,
    }),
    inspect({
      kind: 'REPORTING_REVIEW',
      environment: 'DEMO',
      reconciledTrades: 8,
      closedTrades: 10,
    }),
    inspect({
      kind: 'SQUARE_REVIEW',
      environment: 'DEMO',
      queued: 3,
      failed: 1,
      unknownOutcome: 1,
    }),
  ]);

  assert.deepEqual(
    results.map(result => result.findings[0].role),
    [
      'SCANNER_DIAGNOSTICS',
      'TRADE_LIFECYCLE_ANOMALY',
      'REPORTING_DISCREPANCY',
      'SQUARE_CONTENT',
    ],
  );
  assert.ok(results.every(result => result.explanation === null));
});

test('numeric advisory event counts reject negative, unsafe, and inconsistent inputs', async () => {
  const inspect = createAdvisorySupervisor();
  const invalidEvents = [
    {
      kind: 'STRATEGY_REVIEW',
      environment: 'DEMO',
      verifiedTrades: -1,
      minimumSample: 20,
    },
    {
      kind: 'MARKET_SIGNAL_REVIEW',
      environment: 'DEMO',
      signalCount: 3,
      staleSignalCount: 4,
      minimumSample: 1,
    },
    {
      kind: 'MARKET_SIGNAL_REVIEW',
      environment: 'DEMO',
      signalCount: Number.MAX_SAFE_INTEGER + 1,
      staleSignalCount: 0,
      minimumSample: 1,
    },
    {
      kind: 'TRADE_LIFECYCLE_REVIEW',
      environment: 'DEMO',
      anomalousPositions: -1,
      minimumAnomalies: 0,
    },
    {
      kind: 'REPORTING_REVIEW',
      environment: 'DEMO',
      reconciledTrades: -1,
      closedTrades: 10,
    },
    {
      kind: 'SQUARE_REVIEW',
      environment: 'DEMO',
      queued: 3,
      failed: -1,
      unknownOutcome: 0,
    },
    {
      kind: 'CONSOLIDATED_REVIEW',
      environment: 'DEMO',
      availableSections: -1,
      minimumSections: 3,
    },
  ];

  for (const event of invalidEvents) {
    const result = await inspect(event);
    assert.equal(result.findings.length > 0, true);
    assert.equal(result.explanation, null);
  }
});
