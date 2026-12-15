import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isEligibleScannerCoin,
  isFailoverEligibleScannerCoin,
} from '../lib/scanner-coins';
import {
  isCanonicalUsdtPerpetualSymbol,
  isProviderCompatibleSymbol,
} from '../lib/market-data/alternative-instruments';
import { fetchAlternativePublicCandles } from '../lib/market-data-hub-client';
import {
  describeScannerCandidateProvenance,
  normalizeMarketDataProvider,
  resolveSignalPersistenceTarget,
} from '../lib/scanner-provenance';
import {
  scannerCycleStateAfterRotation,
  selectScannerCycleSymbols,
} from '../lib/scanner-scheduler';

test('failover universe restricts to BINANCE USDT PERPETUAL TRADING without disabling other rows', () => {
  const base = {
    contract_type: 'PERPETUAL',
    trading_status: 'TRADING',
    is_enabled: true,
    asset_class: 'CRYPTO',
  };
  const usdt = { ...base, exchange: 'BINANCE', symbol: 'BTCUSDT', base_asset: 'BTC', quote_asset: 'USDT' };
  const usdc = { ...base, exchange: 'BINANCE', symbol: 'BTCUSDC', base_asset: 'BTC', quote_asset: 'USDC' };
  const u = { ...base, exchange: 'BINANCE', symbol: 'BTCU', base_asset: 'BTC', quote_asset: 'U' };
  const usd1 = { ...base, exchange: 'BINANCE', symbol: 'BTCUSD1', base_asset: 'BTC', quote_asset: 'USD1' };
  const coinm = { ...base, exchange: 'BINANCE_COINM', symbol: 'BNBUSD_PERP', base_asset: 'BNB', quote_asset: 'USD' };
  const tradfi = { ...base, exchange: 'BINANCE', symbol: 'AAPLUSDT', base_asset: 'AAPL', quote_asset: 'USDT', contract_type: 'TRADIFI_PERPETUAL', asset_class: 'TRADFI_EQUITY' };

  assert.equal(isEligibleScannerCoin(usdt), true);
  assert.equal(isEligibleScannerCoin(usdc), false);
  assert.equal(isEligibleScannerCoin(coinm), false);

  assert.equal(isFailoverEligibleScannerCoin(usdt), true);
  assert.equal(isFailoverEligibleScannerCoin(usdc), false);
  assert.equal(isFailoverEligibleScannerCoin(u), false);
  assert.equal(isFailoverEligibleScannerCoin(usd1), false);
  assert.equal(isFailoverEligibleScannerCoin(coinm), false);
  assert.equal(isFailoverEligibleScannerCoin(tradfi), false);
});

test('provider-native compatibility rejects COIN-M, USD1, U, and unsupported quote pairs before HTTP calls', async () => {
  assert.equal(isCanonicalUsdtPerpetualSymbol('PNUTUSDT'), true);
  assert.equal(isCanonicalUsdtPerpetualSymbol('BTCUSDC'), false);
  assert.equal(isCanonicalUsdtPerpetualSymbol('BTCUSD1'), false);
  assert.equal(isCanonicalUsdtPerpetualSymbol('BTCU'), false);
  assert.equal(isCanonicalUsdtPerpetualSymbol('BNBUSD_PERP'), false);

  assert.equal(isProviderCompatibleSymbol('BYBIT_PUBLIC', 'BTCUSDT'), true);
  assert.equal(isProviderCompatibleSymbol('BYBIT_PUBLIC', 'BTCUSDC'), true);
  assert.equal(isProviderCompatibleSymbol('BYBIT_PUBLIC', 'BNBUSD_PERP'), false);
  assert.equal(isProviderCompatibleSymbol('OKX_PUBLIC', 'BTCUSDT'), true);
  assert.equal(isProviderCompatibleSymbol('OKX_PUBLIC', 'BTCUSDC'), true);
  assert.equal(isProviderCompatibleSymbol('OKX_PUBLIC', 'BNBUSD_PERP'), false);
  assert.equal(isProviderCompatibleSymbol('GATEIO_PUBLIC', 'BTCUSDT'), true);
  assert.equal(isProviderCompatibleSymbol('GATEIO_PUBLIC', 'BTCUSDC'), false);
  assert.equal(isProviderCompatibleSymbol('GATEIO_PUBLIC', 'BTCUSD1'), false);

  let fetchCalled = 0;
  const diagnostics = [];
  const res = await fetchAlternativePublicCandles(
    'BNBUSD_PERP',
    '15m',
    210,
    async () => {
      fetchCalled += 1;
      return new Response('{}', { status: 200 });
    },
    3000,
    undefined,
    (diag) => diagnostics.push(diag),
  );
  assert.equal(res, null);
  assert.equal(fetchCalled, 0);
  assert.deepEqual(
    diagnostics.map((d) => [d.provider, d.outcome]),
    [
      ['BYBIT_PUBLIC', 'unsupported'],
      ['OKX_PUBLIC', 'unsupported'],
      ['GATEIO_PUBLIC', 'unsupported'],
    ],
  );
});

test('provider identifier normalization maps OKX to OKX_PUBLIC and keeps fallback executionEligible=false', () => {
  assert.equal(normalizeMarketDataProvider('okx'), 'OKX_PUBLIC');
  assert.equal(normalizeMarketDataProvider('OKX_PUBLIC'), 'OKX_PUBLIC');
  assert.equal(normalizeMarketDataProvider('bybit'), 'BYBIT_PUBLIC');
  assert.equal(normalizeMarketDataProvider('gateio'), 'GATEIO_PUBLIC');
  assert.equal(normalizeMarketDataProvider('binance'), 'BINANCE');

  const okxProv = describeScannerCandidateProvenance('OKX');
  assert.equal(okxProv.marketDataProvider, 'OKX');
  assert.equal(okxProv.executionEligible, false);
  const okxNormalizedProv = describeScannerCandidateProvenance(normalizeMarketDataProvider('OKX'));
  assert.equal(okxNormalizedProv.marketDataProvider, 'OKX_PUBLIC');
  assert.equal(okxNormalizedProv.executionEligible, false);

  const bybitTarget = resolveSignalPersistenceTarget('BYBIT_PUBLIC');
  assert.equal(bybitTarget.executable, false);
  assert.equal(bybitTarget.exchange, 'BYBIT');

  const binanceTarget = resolveSignalPersistenceTarget('BINANCE');
  assert.equal(binanceTarget.executable, true);
  assert.equal(binanceTarget.exchange, 'BINANCE');
});

test('failover rotation wraps cleanly on filtered 517-symbol universe', () => {
  const symbols = Array.from({ length: 517 }, (_, i) => `SYM${i}USDT`);
  const mid = selectScannerCycleSymbols(symbols, 510, { failoverActive: true, maxSymbolsThisCycle: 6 });
  assert.equal(mid.cycleSymbols.length, 6);
  assert.equal(mid.nextCursor, 516);
  assert.equal(scannerCycleStateAfterRotation('COMPLETED', true, mid.nextCursor, mid.cycleSymbols.length), 'PARTIAL');

  const wrap = selectScannerCycleSymbols(symbols, 516, { failoverActive: true, maxSymbolsThisCycle: 6 });
  assert.equal(wrap.cycleSymbols.length, 1);
  assert.equal(wrap.nextCursor, 0);
  assert.equal(scannerCycleStateAfterRotation('COMPLETED', true, wrap.nextCursor, wrap.cycleSymbols.length), 'COMPLETED');
});
