import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTaskBackoffMs, isTaskEvidenceFresh, taskPriorityForRole } from './task-queue.ts';

test('taskPriorityForRole prioritizes risk/protection/financial/system health', () => {
  assert.equal(taskPriorityForRole('RISK_ASSESSMENT'), 10);
  assert.equal(taskPriorityForRole('TRADE_GUARDIAN'), 10);
  assert.equal(taskPriorityForRole('FINANCIAL_AUDITOR'), 20);
  assert.equal(taskPriorityForRole('SYSTEM_MONITOR'), 30);
  assert.equal(taskPriorityForRole('SYSTEM_HEALTH'), 30);
  assert.ok(taskPriorityForRole('MARKET_SENTIMENT') > taskPriorityForRole('FINANCIAL_AUDITOR'));
  assert.ok(taskPriorityForRole('CONSOLIDATED_REPORT') > taskPriorityForRole('MARKET_SENTIMENT'));
});

test('computeTaskBackoffMs is bounded exponential', () => {
  assert.equal(computeTaskBackoffMs(1), 60_000);
  assert.equal(computeTaskBackoffMs(2), 120_000);
  assert.equal(computeTaskBackoffMs(3), 240_000);
  assert.equal(computeTaskBackoffMs(10), 900_000);
});

test('isTaskEvidenceFresh rejects missing/stale/future evidence', () => {
  const now = Date.parse('2026-12-04T18:00:00Z');
  assert.equal(isTaskEvidenceFresh(null, now, 900), false);
  assert.equal(isTaskEvidenceFresh(now - 30_000, now, 900), true);
  assert.equal(isTaskEvidenceFresh(now - 901_000, now, 900), false);
  assert.equal(isTaskEvidenceFresh(now + 60_000, now, 900), false);
});
