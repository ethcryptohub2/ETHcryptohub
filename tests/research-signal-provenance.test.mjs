import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSignalPersistenceTarget } from '../lib/notifications.ts';

test('failover providers persist as non-executable research signals', () => {
  assert.deepEqual(resolveSignalPersistenceTarget('BINANCE'), {
    executable: true,
    exchange: 'BINANCE',
    priceSource: 'BINANCE_USDM_TICKER_LAST_PRICE',
  });
  assert.equal(resolveSignalPersistenceTarget(undefined).executable, true);
  const bybit = resolveSignalPersistenceTarget('BYBIT_PUBLIC');
  assert.equal(bybit.executable, false);
  assert.equal(bybit.exchange, 'BYBIT');
  assert.notEqual(bybit.exchange, 'BINANCE');
  assert.equal(resolveSignalPersistenceTarget('GATEIO_PUBLIC').exchange, 'GATEIO');
  assert.equal(resolveSignalPersistenceTarget('OKX').exchange, 'OKX');
  assert.equal(resolveSignalPersistenceTarget('SMART_EXIT_AI_HUB').exchange, 'AI_HUB');
});
