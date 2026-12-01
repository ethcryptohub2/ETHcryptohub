import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeProviderId,
  providerIdInputSchema,
} from './ai/provider-id.ts';

test('provider accepts numeric and database string IDs', () => {
  assert.equal(normalizeProviderId(101), 101);
  assert.equal(normalizeProviderId('101'), 101);
  assert.equal(providerIdInputSchema.parse('101'), 101);
  assert.equal(providerIdInputSchema.parse(101), 101);
});

test('provider rejects unsafe and malformed IDs', () => {
  for (const value of [
    null, undefined, true, {}, 0, -1,
    NaN, Infinity, 1.5, '', '01',
    '1abc', '1e3', '0x10',
    '9007199254740992',
  ]) {
    assert.throws(() => normalizeProviderId(value));
    assert.equal(providerIdInputSchema.safeParse(value).success, false);
  }
});

test('database and UI identities match', () => {
  const usage = new Map([
    [normalizeProviderId('101'), 5],
  ]);

  assert.equal(
    usage.get(normalizeProviderId(101)),
    5,
  );
});