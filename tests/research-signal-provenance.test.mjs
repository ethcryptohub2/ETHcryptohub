import test from 'node:test';
import assert from 'node:assert/strict';
import { describeScannerCandidateProvenance, resolveSignalPersistenceTarget } from '../lib/notifications.ts';

test('failover providers persist as non-executable research signals', () => {
  assert.deepEqual(resolveSignalPersistenceTarget('BINANCE'), {
    executable: true,
    exchange: 'BINANCE',
    priceSource: 'BINANCE_USDM_TICKER_LAST_PRICE',
  });
  assert.equal(resolveSignalPersistenceTarget(undefined).executable, false);
  assert.equal(resolveSignalPersistenceTarget('').priceSource, 'UNSPECIFIED');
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

test('a ZECUSDT OKX READY candidate stays research-only and does not claim Binance market data', () => {
  const provenance = describeScannerCandidateProvenance('OKX');
  assert.deepEqual(provenance, {
    executionVenue: 'BINANCE',
    marketDataProvider: 'OKX',
    executionEligible: false,
  });
  for (const provider of ['BYBIT_PUBLIC', 'GATEIO_PUBLIC', 'HUB_PRIMARY', undefined]) {
    const candidate = describeScannerCandidateProvenance(provider);
    assert.equal(candidate.executionVenue, 'BINANCE');
    assert.equal(candidate.executionEligible, false, String(provider));
    assert.notEqual(candidate.marketDataProvider, 'BINANCE', String(provider));
  }
  assert.equal(describeScannerCandidateProvenance('BINANCE').executionEligible, true);
});

test('signal write failures identify the normalize function privilege without inventing a signal', async () => {
  const { classifySignalWriteFailure } = await import('../lib/scanner-provenance.ts');
  assert.deepEqual(
    classifySignalWriteFailure(new Error('permission denied for function normalize_signal_symbol')),
    { code: 'schema_privilege', detail: 'normalize_signal_symbol' },
  );
  assert.equal(classifySignalWriteFailure(new Error('duplicate key value violates unique constraint')).code, 'duplicate');
});

test('incomplete Binance exchangeInfo cannot replace the saved universe', async () => {
  const { isCompleteExchangeInfoReplacement } = await import('../lib/scanner-coins.ts');
  assert.equal(isCompleteExchangeInfoReplacement(996, 996), true);
  assert.equal(isCompleteExchangeInfoReplacement(50, 996), false);
  assert.equal(isCompleteExchangeInfoReplacement(0, 0), false);
  assert.equal(isCompleteExchangeInfoReplacement(399, 0), false);
});
