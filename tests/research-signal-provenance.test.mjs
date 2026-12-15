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
  for (const provider of ['BYBIT_PUBLIC', 'OKX', 'GATEIO_PUBLIC']) {
    const target = resolveSignalPersistenceTarget(provider);
    assert.equal(target.executable, false, provider);
    assert.notEqual(target.exchange, 'BINANCE', provider);
  }
});

test('incomplete Binance exchangeInfo cannot replace the saved universe', async () => {
  const { isCompleteExchangeInfoReplacement } = await import('../lib/scanner-coins.ts');
  assert.equal(isCompleteExchangeInfoReplacement(996, 996), true);
  assert.equal(isCompleteExchangeInfoReplacement(50, 996), false);
  assert.equal(isCompleteExchangeInfoReplacement(0, 0), false);
  assert.equal(isCompleteExchangeInfoReplacement(399, 0), false);
});
