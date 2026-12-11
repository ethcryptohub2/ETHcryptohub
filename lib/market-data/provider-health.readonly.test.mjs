import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderHealthTracker } from './provider-health.ts';

test('provider health peek reports expired quota without rolling the in-memory window', () => {
  const tracker = new ProviderHealthTracker({
    id: 'coinapi',
    label: 'CoinAPI',
    dailyLimit: 10,
    capabilities: {
      liveCandles: true,
      liveTickers: false,
      instrumentDiscovery: true,
      historicalOnly: false,
      webSocket: false,
      supportedTimeframes: ['15m'],
    },
  });
  const start = 10_000;
  tracker.recordQuotaUse(3, start);
  const inspectAt = start + 24 * 60 * 60_000 + 1;

  const snapshot = tracker.peekSnapshot(inspectAt);

  assert.equal(snapshot.quota.dailyUsed, 0);
  assert.equal(tracker.dailyUsed, 3);
  assert.equal(tracker.dailyWindowStart, start);
});
