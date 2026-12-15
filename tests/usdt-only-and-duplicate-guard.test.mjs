import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUnderlyingCoinKey,
  deduplicateCanonicalScannerCoins,
  isEligibleScannerCoin,
} from '../lib/scanner-coins';
import { summarizeSectorCoverage } from '../lib/futures-universe';
import {
  evaluateSignalGuardian,
  normalizeSignalSymbol,
} from '../lib/signal-quality-supervisor';

test('USDT-only universe excludes USDC, COIN-M, delivery, delisted, and duplicate underlying assets', () => {
  const base = {
    contract_type: 'PERPETUAL',
    trading_status: 'TRADING',
    is_enabled: true,
    asset_class: 'CRYPTO',
  };
  const records = [
    { ...base, exchange: 'BINANCE', symbol: 'BTCUSDT', base_asset: 'BTC', quote_asset: 'USDT' },
    { ...base, exchange: 'BINANCE', symbol: 'BTCUSDC', base_asset: 'BTC', quote_asset: 'USDC' },
    { ...base, exchange: 'BINANCE', symbol: 'BTCUSD1', base_asset: 'BTC', quote_asset: 'USD1' },
    { ...base, exchange: 'BINANCE', symbol: 'BTCU', base_asset: 'BTC', quote_asset: 'U' },
    { ...base, exchange: 'BINANCE_COINM', symbol: 'BTCUSD_PERP', base_asset: 'BTC', quote_asset: 'USD' },
    { ...base, exchange: 'BINANCE', symbol: 'ETHUSDT_261225', base_asset: 'ETH', quote_asset: 'USDT', contract_type: 'CURRENT_QUARTER' },
    { ...base, exchange: 'BINANCE', symbol: 'OLDUSDT', base_asset: 'OLD', quote_asset: 'USDT', trading_status: 'SETTLING' },
    { ...base, exchange: 'BINANCE', symbol: 'PIXELUSDT', base_asset: 'PIXEL', quote_asset: 'USDT' },
    // Simulate a second row with the same base_asset
    { ...base, exchange: 'BINANCE', symbol: 'BTCUSDT', base_asset: 'BTC', quote_asset: 'USDT' },
  ];

  const { eligible, excludedNonUsdt, duplicatesRemoved } = deduplicateCanonicalScannerCoins(records);
  assert.deepEqual(eligible.map((r) => r.symbol), ['BTCUSDT', 'PIXELUSDT']);
  assert.equal(excludedNonUsdt.length, 6);
  assert.equal(duplicatesRemoved.length, 1);
  assert.equal(isEligibleScannerCoin(records[0]), true);
  assert.equal(isEligibleScannerCoin(records[1]), false);
  assert.equal(buildUnderlyingCoinKey('BTC', 'BTCUSDC'), 'BTC');
});

test('signal guardian enforces one active signal per underlying coin across quote variants and allows post-cooldown re-entry', () => {
  assert.equal(normalizeSignalSymbol('BTCUSDT'), 'BTC');
  assert.equal(normalizeSignalSymbol('BTCUSDC'), 'BTC');
  assert.equal(normalizeSignalSymbol('BTCUSD1'), 'BTC');
  assert.equal(normalizeSignalSymbol('BTCUSD_PERP'), 'BTC');

  const now = Date.UTC(2026, 11, 15, 20, 0, 0);
  const activeBlocked = evaluateSignalGuardian({
    symbol: 'BTCUSDC',
    side: 'LONG',
    evaluatedAtMs: now,
    generatedAtMs: now,
    cooldownMinutes: 45,
    structureReversalConfirmed: false,
    activeSignal: { id: 'sig-1', side: 'LONG' },
    lastClosedSignal: null,
  });
  assert.equal(activeBlocked.allowed, false);
  assert.ok(activeBlocked.reasons.some((r) => r.includes('ACTIVE')));

  const postCooldown = evaluateSignalGuardian({
    symbol: 'BTCUSDT',
    side: 'LONG',
    evaluatedAtMs: now,
    generatedAtMs: now,
    cooldownMinutes: 45,
    structureReversalConfirmed: false,
    activeSignal: null,
    lastClosedSignal: { id: 'sig-1', side: 'LONG', closedAtMs: now - 50 * 60_000 },
  });
  assert.equal(postCooldown.allowed, true);
});

test('sector coverage attaches tags to canonical underlying coin and marks unknown coins Unclassified without dropping small caps', () => {
  const coverage = summarizeSectorCoverage([
    { symbol: 'BTCUSDT', baseAsset: 'BTC' },
    { symbol: 'IMXUSDT', baseAsset: 'IMX' },
    { symbol: 'SMALLCAPNEWUSDT', baseAsset: 'SMALLCAPNEW' },
  ]);
  assert.equal(coverage.totalUnderlyingCoins, 3);
  assert.equal(coverage.classifiedCount, 2);
  assert.equal(coverage.unclassifiedCount, 1);
  assert.equal(coverage.sectorCounts.Unclassified, 1);
  assert.ok(coverage.sectorCounts.GAMING >= 1);
  assert.ok(coverage.coins.some((c) => c.symbol === 'SMALLCAPNEWUSDT' && c.sectors[0] === 'Unclassified'));
});
