import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_TASK_MAX_PENDING_AGE_HOURS,
  computeTaskBackoffMs,
  expireStaleTasks,
  getTaskQueueMetrics,
  isTaskEvidenceFresh,
  nextUtcMidnightIso,
  releaseDueDeferredTasks,
  settleAgentTasks,
  taskPriorityForRole,
} from './task-queue.ts';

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

function recordingQuery(handler = () => ({ rows: [], rowCount: 0 })) {
  const calls = [];
  const fn = async (sql, values = []) => {
    calls.push({ sql, values });
    return handler(sql, values);
  };
  fn.calls = calls;
  return fn;
}

test('nextUtcMidnightIso rolls to the next UTC day boundary', () => {
  assert.equal(
    nextUtcMidnightIso(Date.parse('2026-12-05T13:45:00Z')),
    '2026-12-06T00:00:00.000Z',
  );
  assert.equal(
    nextUtcMidnightIso(Date.parse('2026-12-05T00:00:00Z')),
    '2026-12-06T00:00:00.000Z',
  );
});

test('expireStaleTasks expires evidence-stale rows and backlog older than six hours', async () => {
  const q = recordingQuery(() => ({ rows: [{ id: 9 }], rowCount: 1 }));
  const expired = await expireStaleTasks(q, '2026-12-10T00:00:00.000Z');
  assert.equal(expired, 1);
  assert.match(q.calls[0].sql, /evidence_at IS NOT NULL/);
  assert.match(q.calls[0].sql, /created_at < NOW\(\)/);
  assert.equal(q.calls[0].values[0], AI_TASK_MAX_PENDING_AGE_HOURS);
});

test('releaseDueDeferredTasks only releases deferred rows past run_after under max attempts', async () => {
  const q = recordingQuery(() => ({ rows: [{ id: 1 }], rowCount: 1 }));
  const released = await releaseDueDeferredTasks(q);
  assert.equal(released, 1);
  assert.match(q.calls[0].sql, /status = 'pending'/);
  assert.match(q.calls[0].sql, /status = 'deferred'/);
  assert.match(q.calls[0].sql, /run_after <= NOW\(\)/);
  assert.match(q.calls[0].sql, /attempts < max_attempts/);
});

test('settleAgentTasks success completes claimed rows and expires sibling open tasks', async () => {
  const q = recordingQuery(() => ({ rows: [], rowCount: 1 }));
  await settleAgentTasks(q, {
    agentId: 7,
    owner: 'worker-a',
    claimedTasks: [{ id: 11, attempts: 1, max_attempts: 5 }],
    outcome: 'success',
  });
  const sql = q.calls.map((c) => c.sql).join('\n');
  assert.match(sql, /status = 'completed'/);
  assert.match(sql, /lease_owner = \$2/);
  assert.match(sql, /Superseded by completed advisory run/);
  assert.match(sql, /status = 'expired'/);
});

test('settleAgentTasks disabled expires all open tasks for the agent', async () => {
  const q = recordingQuery(() => ({ rows: [], rowCount: 2 }));
  await settleAgentTasks(q, {
    agentId: 7,
    owner: 'worker-a',
    claimedTasks: [],
    outcome: 'disabled',
  });
  assert.equal(q.calls.length, 1);
  assert.match(q.calls[0].sql, /Agent disabled; open tasks expired/);
  assert.match(q.calls[0].sql, /status = 'expired'/);
  assert.deepEqual(q.calls[0].values.slice(0, 2), [7, 'worker-a']);
});

test('settleAgentTasks quota defers open tasks until the UTC quota reset', async () => {
  const q = recordingQuery(() => ({ rows: [], rowCount: 3 }));
  const reset = '2026-12-06T00:00:00.000Z';
  await settleAgentTasks(q, {
    agentId: 7,
    owner: 'worker-a',
    claimedTasks: [],
    outcome: 'quota',
    nextResetIso: reset,
  });
  assert.equal(q.calls.length, 1);
  assert.match(q.calls[0].sql, /status = 'deferred'/);
  assert.match(q.calls[0].sql, /UTC quota reset/);
  assert.equal(q.calls[0].values[2], reset);
});

test('settleAgentTasks failure retries claimed task with bounded backoff and fences siblings', async () => {
  const q = recordingQuery((sql) => {
    if (sql.includes('RETURNING status')) return { rows: [{ status: 'deferred' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  await settleAgentTasks(q, {
    agentId: 7,
    owner: 'worker-a',
    claimedTasks: [{ id: 11, attempts: 2, max_attempts: 5 }],
    outcome: 'failure',
    error: 'provider timeout',
    backoffMs: 120_000,
  });
  const deferCall = q.calls.find((c) => c.sql.includes('RETURNING status'));
  assert.ok(deferCall);
  assert.equal(deferCall.values[0], 11);
  assert.equal(deferCall.values[1], 'worker-a');
  assert.equal(deferCall.values[3], true);
  assert.equal(deferCall.values[4], 120_000);
  const siblingCall = q.calls.find((c) => c.sql.includes('GREATEST(run_after'));
  assert.ok(siblingCall);
  assert.equal(siblingCall.values[0], 7);
  assert.equal(siblingCall.values[1], 120_000);
});

test('settleAgentTasks failure dead-letters claimed task at max attempts', async () => {
  const q = recordingQuery((sql) => {
    if (sql.includes('RETURNING status')) return { rows: [{ status: 'failed' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  await settleAgentTasks(q, {
    agentId: 7,
    owner: 'worker-a',
    claimedTasks: [{ id: 11, attempts: 5, max_attempts: 5 }],
    outcome: 'failure',
    backoffMs: 0,
  });
  const deferCall = q.calls.find((c) => c.sql.includes('RETURNING status'));
  assert.ok(deferCall);
  assert.equal(deferCall.values[0], 11);
  assert.equal(deferCall.values[1], 'worker-a');
  // attempts >= max_attempts -> non-retryable, task dead-letters as 'failed'.
  assert.equal(deferCall.values[3], false);
});

test('getTaskQueueMetrics aggregates status counts, timing, per-agent and failures', async () => {
  const q = recordingQuery((sql) => {
    if (sql.includes('GROUP BY status')) {
      return { rows: [
        { status: 'pending', c: 3 },
        { status: 'deferred', c: 2 },
        { status: 'failed', c: 1 },
      ] };
    }
    if (sql.includes('oldest_pending_at')) {
      return { rows: [{ oldest_pending_at: '2026-12-05T01:00:00+00', next_retry_at: '2026-12-06T00:00:00+00' }] };
    }
    if (sql.includes('open_count')) {
      return { rows: [{ agent_id: 4, agent_name: 'Risk Guardian', open_count: 2, failed_count: 1 }] };
    }
    if (sql.includes('last_error')) {
      return { rows: [{ id: 9, agent_id: 4, agent_name: 'Risk Guardian', attempts: 5, max_attempts: 5, last_error: 'quota', updated_at: '2026-12-05T02:00:00+00' }] };
    }
    return { rows: [] };
  });
  const metrics = await getTaskQueueMetrics(q);
  assert.equal(metrics.byStatus.pending, 3);
  assert.equal(metrics.byStatus.deferred, 2);
  assert.equal(metrics.byStatus.failed, 1);
  assert.equal(metrics.backlog, 5);
  assert.equal(metrics.oldestPendingAt, '2026-12-05T01:00:00+00');
  assert.equal(metrics.nextRetryAt, '2026-12-06T00:00:00+00');
  assert.equal(metrics.perAgentOpen[0].agentName, 'Risk Guardian');
  assert.equal(metrics.recentFailures[0].attempts, 5);
});

test('getTaskQueueMetrics degrades to empty metrics when storage is unavailable', async () => {
  const q = async () => { throw new Error('relation does not exist'); };
  const metrics = await getTaskQueueMetrics(q);
  assert.equal(metrics.backlog, 0);
  assert.deepEqual(metrics.perAgentOpen, []);
});
