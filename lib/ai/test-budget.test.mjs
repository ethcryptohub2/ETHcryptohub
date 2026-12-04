import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isProviderCooldownActive,
  providerFailureCooldownMs,
} from './test-budget.ts';

test('provider failures have bounded cooldowns for automatic failover', () => {
  assert.equal(providerFailureCooldownMs('CREDITS_EXHAUSTED_402'), 60 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('RATE_LIMIT_429'), 60 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('AUTHENTICATION_401'), 15 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('ACCESS_DENIED_403'), 15 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('NETWORK'), 60 * 1000);
  assert.equal(providerFailureCooldownMs('UNKNOWN'), 0);
  assert.equal(providerFailureCooldownMs(null), 0);
});

test('isProviderCooldownActive clears after success or 60m across UTC midnight', () => {
  const errAt = '2026-12-03T23:50:00.000Z';
  assert.equal(
    isProviderCooldownActive({
      lastErrorCode: 'RATE_LIMIT_429',
      lastErrorAt: errAt,
      lastOkAt: null,
      providerUpdatedAt: '2026-12-03T17:00:00.000Z',
      nowMs: Date.parse('2026-12-04T00:20:00.000Z'),
    }),
    true,
  );
  assert.equal(
    isProviderCooldownActive({
      lastErrorCode: 'RATE_LIMIT_429',
      lastErrorAt: errAt,
      lastOkAt: null,
      providerUpdatedAt: '2026-12-03T17:00:00.000Z',
      nowMs: Date.parse('2026-12-04T00:50:00.000Z'),
    }),
    false,
  );
  assert.equal(
    isProviderCooldownActive({
      lastErrorCode: 'RATE_LIMIT_429',
      lastErrorAt: errAt,
      lastOkAt: '2026-12-03T23:55:00.000Z',
      providerUpdatedAt: '2026-12-03T17:00:00.000Z',
      nowMs: Date.parse('2026-12-04T00:05:00.000Z'),
    }),
    false,
  );
  assert.equal(
    isProviderCooldownActive({
      lastErrorCode: 'CREDITS_EXHAUSTED_402',
      lastErrorAt: errAt,
      lastOkAt: null,
      providerUpdatedAt: '2026-12-03T23:55:00.000Z',
      bypassConfigCooldownOnEdit: true,
      nowMs: Date.parse('2026-12-04T00:05:00.000Z'),
    }),
    true,
  );
});
