import test from 'node:test';
import assert from 'node:assert/strict';
import { providerFailureCooldownMs } from './test-budget.ts';

test('provider failures have bounded cooldowns for automatic failover', () => {
  assert.equal(providerFailureCooldownMs('CREDITS_EXHAUSTED_402'), 60 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('RATE_LIMIT_429'), 60 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('AUTHENTICATION_401'), 15 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('ACCESS_DENIED_403'), 15 * 60 * 1000);
  assert.equal(providerFailureCooldownMs('NETWORK'), 60 * 1000);
  assert.equal(providerFailureCooldownMs('UNKNOWN'), 0);
  assert.equal(providerFailureCooldownMs(null), 0);
});
