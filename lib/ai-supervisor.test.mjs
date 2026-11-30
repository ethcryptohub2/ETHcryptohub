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
