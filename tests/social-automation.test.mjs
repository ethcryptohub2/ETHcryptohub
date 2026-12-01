import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cashtagForSymbol,
  buildHashtags,
} from '../../Ethcryptohub-square/lib/social-automation/hashtags.ts';
import {
  directionAwareMovement,
  formatPrice,
} from '../../Ethcryptohub-square/lib/social-automation/templates.ts';

test('cashtags use exchange suffix metadata without ambiguous stripping', () => {
  assert.equal(cashtagForSymbol('BTCUSDT'), '$BTC');
  assert.equal(cashtagForSymbol('ETHUSDT'), '$ETH');
  assert.equal(cashtagForSymbol('SOLUSDC'), '$SOL');
  assert.equal(cashtagForSymbol('NOT-A-SYMBOL'), null);
});

test('hashtags are deduplicated and validated', () => {
  const payload = {
    publicSignalId: 'SE-test',
    symbol: 'BTCUSDT',
    side: 'LONG',
    strategy: 'STANDARD',
    timeframe: '15m',
    entryPrice: 95000,
    entryZoneLow: 94900,
    entryZoneHigh: 95100,
    tp1: 95750,
    tp2: 96500,
    tp3: 97500,
    stopLoss: 94000,
    generatedAt: new Date().toISOString(),
    expiresAt: new Date().toISOString(),
    marketObservationOnly: true,
  };
  const result = buildHashtags(payload, 'ENTRY_READY', ['#SmartExit', '#Bad Tag', '#ETHcryptohub'], true);
  assert.equal((result.match(/#SmartExit/g) ?? []).length, 1);
  assert.equal((result.match(/\$BTC/g) ?? []).length, 1);
  assert.equal(result.includes('#Bad Tag'), false);
});

test('direction-aware movement distinguishes longs and shorts', () => {
  assert.equal(directionAwareMovement(100, 110, 'LONG'), 10);
  assert.equal(directionAwareMovement(100, 90, 'LONG'), -10);
  assert.equal(directionAwareMovement(100, 90, 'SHORT'), 10);
  assert.equal(directionAwareMovement(100, 110, 'SHORT'), -10);
  assert.equal(Number.isFinite(directionAwareMovement(0, 10, 'LONG')), false);
});

test('price formatting preserves practical precision', () => {
  assert.equal(formatPrice('BTCUSDT', 95000), '95000');
  assert.equal(formatPrice('ETHUSDT', 3000), '3000');
  assert.equal(formatPrice('DOGEUSDT', 0.123456), '0.123456');
});
