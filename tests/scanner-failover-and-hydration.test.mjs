import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { fetchAlternativePublicCandles } from '../lib/market-data-hub-client';
import { binanceRateLimiter } from '../lib/binance-rate-limit';

test('Scanner components initialize client-only state deterministically for SSR hydration', async () => {
  const scannerSrc = await fs.readFile(new URL('../app/scanner/scanner.tsx', import.meta.url), 'utf8');
  const sectionsSrc = await fs.readFile(new URL('../app/scanner/signal-dashboard-sections.tsx', import.meta.url), 'utf8');
  const alarmSrc = await fs.readFile(new URL('../app/use-alarm-preferences.ts', import.meta.url), 'utf8');

  assert.match(scannerSrc, /useState<RefreshMinutes>\(2\)/);
  assert.match(scannerSrc, /useState\(false\);\s*\r?\n\s*useEffect/);
  assert.doesNotMatch(scannerSrc, /useState<RefreshMinutes>\(\(\) =>/);
  assert.doesNotMatch(sectionsSrc, /useState\(\(\) => Date\.now\(\)\)/);
  assert.match(sectionsSrc, /useState\(0\)/);
  assert.match(alarmSrc, /useState<UnifiedAlarmPreferences>\(DEFAULT_UNIFIED_PREFERENCES\)/);
  assert.match(alarmSrc, /useState\(false\)/);
  assert.doesNotMatch(alarmSrc, /useState<UnifiedAlarmPreferences>\(\(\) => loadStoredAlarmPreferences/);
});

test('Scanner scheduler propagates runtime failoverActive and guards WebSockets on Cloudflare Workers', async () => {
  const schedulerSrc = await fs.readFile(new URL('../lib/scanner-scheduler.ts', import.meta.url), 'utf8');

  assert.match(schedulerSrc, /syncBinanceScannerUniverse\(null\)\.catch\(\(err\) => \{\s*\r?\n\s*if \(\(err instanceof BinanceCooldownError \|\| err instanceof BinanceMarketDataError\) && hasBackupLiveProvider\) \{\s*\r?\n\s*failoverActive = true;/);
  assert.match(schedulerSrc, /loadMarketResearchProvider\(\)\.catch/);

  assert.match(schedulerSrc, /navigator\.userAgent === 'Cloudflare-Workers'/);
  assert.match(schedulerSrc, /!failoverActive && !isWorkersRuntime && binanceRateLimiter\.getStatus\(\)\.state !== 'OPEN'/);
  assert.match(schedulerSrc, /allowFailoverMode:\s*failoverActive/);
  assert.match(schedulerSrc, /const orderedSymbols = failoverActive/);
  assert.match(schedulerSrc, /setBatchStage\(failoverActive \? 'failover-prefetch' : 'technical-analysis'\)/);
  assert.match(schedulerSrc, /if \(failoverActive\)\s*\{\s*\r?\n\s*const remainingBudget/);
  assert.match(schedulerSrc, /failoverActive\s*\r?\n\s*\?\s*async \(sym, tf\)/);
});

test('Alternative public candle failover recovers when Binance returns 403 and fails safely when all providers fail', async () => {
  const originalFetch = globalThis.fetch;
  binanceRateLimiter.resetForTests?.();

  try {
    // 1) Simulate Binance 403 while Bybit backup returns valid klines
    let bybitCalls = 0;
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('binance.com')) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.includes('bybit.com') && url.includes('instruments-info')) {
        return Response.json({
          retCode: 0,
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                contractType: 'LinearPerpetual',
                status: 'Trading',
                baseCoin: 'BTC',
                quoteCoin: 'USDT',
              },
            ],
          },
        });
      }
      if (url.includes('bybit.com')) {
        bybitCalls += 1;
        const baseTs = Math.floor((Date.now() - 26 * 900_000) / 900_000) * 900_000;
        const rows = Array.from({ length: 25 }, (_, i) => [
          String(baseTs + i * 900_000),
          '95000',
          '95200',
          '94800',
          '95100',
          '120',
          '11412000',
        ]);
        return Response.json({ retCode: 0, result: { list: rows.reverse() } });
      }
      return new Response('Unavailable', { status: 503 });
    };

    const diagnostics = [];
    const recovered = await fetchAlternativePublicCandles(
      'BTCUSDT',
      '15m',
      25,
      globalThis.fetch,
      5000,
      undefined,
      (d) => diagnostics.push(d),
    );
    assert.ok(recovered, `Expected Bybit backup candles; diagnostics=${JSON.stringify(diagnostics)}`);
    assert.equal(recovered.provider, 'BYBIT_PUBLIC');
    assert.equal(recovered.candles.length, 25);
    assert.equal(bybitCalls, 1);

    // 2) Simulate all backup providers unavailable -> returns null safely without fabricating candles
    globalThis.fetch = async () => new Response('Service Unavailable', { status: 503 });
    const unavailable = await fetchAlternativePublicCandles('BTCUSDT', '15m', 25, undefined, 5000);
    assert.equal(unavailable, null);
  } finally {
    globalThis.fetch = originalFetch;
    binanceRateLimiter.resetForTests?.();
  }
});
