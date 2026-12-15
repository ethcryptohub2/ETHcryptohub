import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  acquireExecutionLock,
  renewExecutionLock,
  releaseExecutionLock,
} from '../lib/scanner-lock.ts';
import {
  classifyScannerUniverseBucket,
  isEligibleScannerCoin,
} from '../lib/scanner-coins.ts';

function createInMemoryLockQuery() {
  let row = null;
  const queryFn = async (sql, params = []) => {
    if (sql.includes('INSERT INTO public.app_settings')) {
      const payload = JSON.parse(params[1]);
      const now = Number(params[2]);
      const legacyCutoff = Number(params[3]);
      if (!row) {
        row = payload;
        return { rows: [{ value_json: row }] };
      }
      const isIdle = row.status !== 'RUNNING';
      const isLeaseExpired = row.leaseUntil != null && Number(row.leaseUntil) < now;
      const isLegacyExpired = row.leaseUntil == null && Number(row.lockedAt ?? 0) < legacyCutoff;
      if (isIdle || isLeaseExpired || isLegacyExpired) {
        row = payload;
        return { rows: [{ value_json: row }] };
      }
      return { rows: [] };
    }
    if (sql.includes('SELECT value_json FROM public.app_settings')) {
      return { rows: row ? [{ value_json: row }] : [] };
    }
    if (sql.includes('UPDATE public.app_settings') && sql.includes('heartbeatAt')) {
      const ownerId = params[1];
      const now = Number(params[2]);
      const leaseUntil = Number(params[3]);
      if (row && row.status === 'RUNNING' && row.ownerId === ownerId) {
        row = { ...row, heartbeatAt: now, leaseUntil, lockedAt: now };
        return { rows: [{ key: 'scanner_execution_lock' }] };
      }
      return { rows: [] };
    }
    if (sql.includes('UPDATE public.app_settings')) {
      const payload = JSON.parse(params[0]);
      const ownerId = params[2];
      if (row && (row.ownerId === ownerId || row.ownerId == null)) {
        row = payload;
        return { rows: [{ key: 'scanner_execution_lock' }] };
      }
      return { rows: [] };
    }
    return { rows: [] };
  };
  return { queryFn, getRow: () => row, setRow: (next) => { row = next; } };
}

test('execution lock blocks concurrent scan while lease is active and allows owner-scoped release', async () => {
  const store = createInMemoryLockQuery();
  const t0 = 1_700_000_000_000;

  const first = await acquireExecutionLock({ now: t0, ttlMs: 60_000, ownerId: 'owner-1', queryFn: store.queryFn });
  assert.equal(first.acquired, true);

  const concurrent = await acquireExecutionLock({ now: t0 + 5_000, ttlMs: 60_000, ownerId: 'owner-2', queryFn: store.queryFn });
  assert.equal(concurrent.acquired, false);

  const renewed = await renewExecutionLock('owner-1', { now: t0 + 10_000, ttlMs: 60_000, queryFn: store.queryFn });
  assert.equal(renewed, true);

  // Wrong owner cannot release active owner-1 lock
  const wrongRelease = await releaseExecutionLock('owner-2', { ok: false }, { now: t0 + 11_000, queryFn: store.queryFn });
  assert.equal(wrongRelease, false);
  assert.equal(store.getRow().status, 'RUNNING');

  const released = await releaseExecutionLock('owner-1', { ok: true }, { now: t0 + 12_000, queryFn: store.queryFn });
  assert.equal(released, true);
  assert.equal(store.getRow().status, 'IDLE');
});

test('execution lock recovers crashed/expired lease without letting stale owner clobber new owner', async () => {
  const store = createInMemoryLockQuery();
  const t0 = 1_700_000_000_000;

  await acquireExecutionLock({ now: t0, ttlMs: 60_000, ownerId: 'crashed-owner', queryFn: store.queryFn });

  // After TTL expires, new owner recovers the lock
  const recovered = await acquireExecutionLock({ now: t0 + 61_000, ttlMs: 60_000, ownerId: 'new-owner', queryFn: store.queryFn });
  assert.equal(recovered.acquired, true);
  assert.equal(store.getRow().ownerId, 'new-owner');

  // If crashed-owner wakes up late and runs finally, it must NOT release new-owner's lock
  const lateRelease = await releaseExecutionLock('crashed-owner', null, { now: t0 + 62_000, queryFn: store.queryFn });
  assert.equal(lateRelease, false);
  assert.equal(store.getRow().status, 'RUNNING');
  assert.equal(store.getRow().ownerId, 'new-owner');
});

test('multi-universe classification separates crypto perpetuals, COIN-M, TradFi, and delivery contracts', () => {
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSDT', quote_asset: 'USDT', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_USDM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSDC', quote_asset: 'USDC', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_USDM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSD1', quote_asset: 'USD1', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_USDM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSD_PERP', quote_asset: 'USD', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_COINM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'NVDAUSDT', quote_asset: 'USDT', contract_type: 'TRADIFI_PERPETUAL', asset_class: 'TRADFI_EQUITY' }),
    'TRADFI_FUTURES',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSD_261225', quote_asset: 'USD', contract_type: 'CURRENT_QUARTER', asset_class: 'CRYPTO' }),
    'DELIVERY_FUTURES',
  );

  // Eligibility: BINANCE USDT crypto perpetuals -> true; USDC / COIN-M / TradFi / delivery / disabled -> false
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSDT', base_asset: 'BTC', quote_asset: 'USDT', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), true);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSDC', base_asset: 'BTC', quote_asset: 'USDC', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), false);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSD_PERP', base_asset: 'BTC', quote_asset: 'USD', exchange: 'BINANCE_COINM',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), false);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCDOMUSDT', base_asset: 'BTCDOM', quote_asset: 'USDT', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'TRADFI_INDEX',
  }), false);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSD_261225', base_asset: 'BTC', quote_asset: 'USD', exchange: 'BINANCE_COINM',
    contract_type: 'CURRENT_QUARTER', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), false);
  assert.equal(isEligibleScannerCoin({
    symbol: 'ETHUSDT', base_asset: 'ETH', quote_asset: 'USDT', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: false, asset_class: 'CRYPTO',
  }), false);
});

test('wrangler.jsonc configures cron trigger and worker.js exposes scheduled() without exposing internal cron route publicly', () => {
  const root = process.cwd();
  const wrangler = JSON.parse(fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8'));
  assert.ok(Array.isArray(wrangler.triggers?.crons) && wrangler.triggers.crons.length > 0);

  const workerSrc = fs.readFileSync(path.join(root, 'cloudflare/worker.js'), 'utf8');
  assert.match(workerSrc, /async scheduled\s*\(/);
  assert.match(workerSrc, /\/api\/internal\/scanner-cron/);
  assert.doesNotMatch(workerSrc, /\['\/api\/internal\/scanner-cron'/);
});

import { resolveAlternativeInstrument } from '../lib/market-data/alternative-instruments.ts';
import { fetchAlternativePublicCandles } from '../lib/market-data-hub-client.ts';
import { requestAiHubSignalAdvisories } from '../lib/ai-hub-signal-supervisor.ts';
import { POST as scannerCronPost } from '../app/api/internal/scanner-cron/route.ts';

test('resolveAlternativeInstrument supports 1000* prefixes and USDC linear perpetuals on Bybit/OKX', async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('api.bybit.com/v5/market/instruments-info')) {
      return new Response(JSON.stringify({
        retCode: 0,
        result: {
          list: [
            { symbol: '1000BONKUSDT', baseCoin: '1000BONK', quoteCoin: 'USDT', status: 'Trading', contractType: 'LinearPerpetual', contractSize: '1' },
            { symbol: '1000PEPEUSDC', baseCoin: '1000PEPE', quoteCoin: 'USDC', status: 'Trading', contractType: 'LinearPerpetual', contractSize: '1' },
          ],
          nextPageCursor: '',
        },
      }), { status: 200 });
    }
    if (u.includes('www.okx.com/api/v5/public/instruments')) {
      return new Response(JSON.stringify({
        code: '0',
        data: [
          { instId: 'BONK-USDC-SWAP', state: 'live', ctValCcy: 'BONK', ctVal: '1000' },
        ],
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const bybitUsdc = await resolveAlternativeInstrument('BYBIT_PUBLIC', '1000PEPEUSDC', mockFetch);
  assert.equal(bybitUsdc?.providerSymbol, '1000PEPEUSDC');
  assert.equal(bybitUsdc?.quoteAsset, 'USDC');

  const okxBonkUsdc = await resolveAlternativeInstrument('OKX_PUBLIC', '1000BONKUSDC', mockFetch);
  assert.equal(okxBonkUsdc?.providerSymbol, 'BONK-USDC-SWAP');
  assert.equal(okxBonkUsdc?.priceMultiplier, 1000);
});

test('fetchAlternativePublicCandles cools down 403 provider and fails cleanly when all providers fail', async () => {
  let bybitCalls = 0;
  const allFailFetch = async (url) => {
    if (String(url).includes('api.bybit.com')) {
      bybitCalls += 1;
      return new Response('Forbidden', { status: 403 });
    }
    return new Response('Not Found', { status: 404 });
  };
  const diag1 = [];
  const res1 = await fetchAlternativePublicCandles('NONEXISTENTUSDT', '15m', 210, allFailFetch, 3000, undefined, (d) => diag1.push(d));
  assert.equal(res1, null);
  assert.ok(diag1.some((d) => d.provider === 'BYBIT_PUBLIC' && d.statusCode === 403));

  const diag2 = [];
  await fetchAlternativePublicCandles('NONEXISTENT2USDT', '15m', 210, allFailFetch, 3000, undefined, (d) => diag2.push(d));
  // Second call skips Bybit because it is in 60s 403 cooldown
  assert.equal(bybitCalls, 1);
  assert.ok(diag2.some((d) => d.provider === 'BYBIT_PUBLIC' && d.statusCode === 403));
});

test('AI Hub advisory handles deterministic mock APPROVE and falls back cleanly on 503', async () => {
  const now = Date.now();
  const baseCandles = Array.from({ length: 220 }, (_, i) => ({
    openTime: now - (220 - i) * 900_000,
    closeTime: now - (219 - i) * 900_000 - 1,
    open: 100 + i * 0.1,
    high: 101 + i * 0.1,
    low: 99.5 + i * 0.1,
    close: 100.5 + i * 0.1,
    volume: 10000,
    quoteVolume: 1_000_000,
  }));
  const mockCandidate = {
    symbol: 'BTCUSDT',
    timeframe: '15m',
    status: 'READY',
    side: 'LONG',
    price: 122,
    priceChangePercent24h: 2.5,
    quoteVolume24h: 500_000_000,
    relativeVolume: 1.8,
    btcDirection: 'BULLISH',
    lastCandleCloseAt: new Date(now - 60_000).toISOString(),
    warnings: [],
    score: { value: 95 },
    ema: { direction: 'BULLISH', ema9: 121.5, ema20: 120.8, ema50: 119.5, ema100: 118, ema200: 115 },
    supertrend: { direction: 'BULLISH', atr: 1.5 },
    indicators: { rsi14: 58, macdLine: 0.8, macdSignal: 0.4, macdHistogram: 0.4, adx14: 28, rollingVwap20: 121 },
    supportResistance: { support: 119, resistance: 128 },
    setup: {
      side: 'LONG',
      entryPrice: 122,
      entryZoneLow: 121.5,
      entryZoneHigh: 122.5,
      initialStop: 120,
      tp1: 126,
      tp2: 128,
      tp3: 130,
    },
  };

  const env = {
    SMARTEXIT_DEPLOYMENT_ENV: 'staging',
    SMARTEXIT_AI_HUB_SIGNAL_SUPERVISOR_ENABLED: 'true',
    SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    AI_GATEWAY_API_KEY: 'test-key',
    AI_GATEWAY_URL: 'https://smartexit-ai-hub.vercel.app',
  };

  const approveMap = await requestAiHubSignalAdvisories([mockCandidate], 'BULLISH', {
    env,
    now: () => now,
    fetcher: async () => new Response(JSON.stringify({
      request_id: 'req-1',
      shadow_mode: true,
      decisions: [{
        id: `BTCUSDT:15m:LONG:${Date.parse(mockCandidate.lastCandleCloseAt)}`,
        decision: 'APPROVE',
        quality_score: 94,
        evidence: ['Strong trend'],
        risks: [],
      }],
    }), { status: 200 }),
  });
  assert.equal(approveMap?.size, 1);

  const unavailableMap = await requestAiHubSignalAdvisories([mockCandidate], 'BULLISH', {
    env,
    now: () => now,
    fetcher: async () => new Response('Service Unavailable', { status: 503 }),
  });
  const firstAdvisory = unavailableMap ? Array.from(unavailableMap.values())[0] : null;
  assert.equal(firstAdvisory?.status, 'WAIT');
});

test('scanner-cron route rejects unauthorized public requests without internal header', async () => {
  const req = new Request('https://example.com/api/internal/scanner-cron', { method: 'POST' });
  const res = await scannerCronPost(req);
  assert.equal(res.status, 403);
});

import { fetchHubCandlesWithBackup } from '../lib/market-data-hub-client.ts';
import { POST as squareCronPost } from '../app/api/internal/square-cron/route.ts';

test('fetchHubCandlesWithBackup preserves HTTP 503 statusCode diagnostic instead of overwriting with invalid_response', async () => {
  const diagnostics = [];
  const res = await fetchHubCandlesWithBackup(
    'ATOMUSDT',
    '15m',
    210,
    {
      primaryBaseUrl: 'https://hub.example.com',
      apiKey: 'test-key',
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'Market data unavailable.' }), { status: 503 }),
    },
    { forceRefresh: true, onProviderDiagnostic: (d) => diagnostics.push(d) },
  );
  assert.equal(res, null);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].provider, 'HUB_PRIMARY');
  assert.equal(diagnostics[0].outcome, 'http_error');
  assert.equal(diagnostics[0].statusCode, 503);
});

test('square-cron route rejects unauthorized public requests without internal header', async () => {
  const req = new Request('https://example.com/api/internal/square-cron', { method: 'POST' });
  const res = await squareCronPost(req);
  assert.equal(res.status, 403);
});

import { BinanceMarketScannerService } from '../smartexit/apps/api/src/services/market-scanner.ts';

test('BinanceMarketScannerService always populates dataProvider on analyzed and unavailable candidates', async () => {
  const now = Date.now();
  const candles = Array.from({ length: 220 }, (_, i) => ({
    openTime: now - (220 - i) * 900_000,
    closeTime: now - (219 - i) * 900_000 - 1,
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    volume: 1000,
  }));
  const scanner = new BinanceMarketScannerService(
    {
      list: async () => ({
        exchange: 'BINANCE',
        market: 'USDⓈ-M FUTURES',
        source: 'ALT_SHADOW_PUBLIC_CEX',
        updatedAt: new Date(now).toISOString(),
        symbols: [
          {
            symbol: 'BTCUSDT',
            contractType: 'PERPETUAL',
            baseAsset: 'BTC',
            quoteAsset: 'USDT',
            lastPrice: 100.5,
            priceChangePercent24h: 1.0,
            quoteVolume24h: 100_000_000,
            tradeCount24h: 1000,
            dataProvider: 'OKX_PUBLIC',
          },
          {
            symbol: 'MISSINGUSDT',
            contractType: 'PERPETUAL',
            baseAsset: 'MISSING',
            quoteAsset: 'USDT',
            lastPrice: 10,
            priceChangePercent24h: 0,
            quoteVolume24h: 50_000_000,
            tradeCount24h: 500,
            dataProvider: 'UNAVAILABLE',
          },
        ],
      }),
    },
    globalThis.fetch,
    () => now,
    null,
    async (sym) => {
      if (sym === 'BTCUSDT') return candles;
      throw new Error('unavailable');
    },
  );
  const res = await scanner.scan({
    quoteAsset: 'ALL',
    timeframe: '15m',
    symbols: ['BTCUSDT', 'MISSINGUSDT'],
    minimumVolume: 5_000_000,
    limit: 10,
    atrPeriod: 10,
    multiplier: 3,
    maxAgeSeconds: 1800,
    minimumScore: 60,
  });
  const btc = res.candidates.find((c) => c.symbol === 'BTCUSDT');
  const missing = res.candidates.find((c) => c.symbol === 'MISSINGUSDT');
  assert.equal(btc?.dataProvider, 'OKX_PUBLIC');
  assert.equal(missing?.status, 'DATA_UNAVAILABLE');
  assert.equal(missing?.dataProvider, 'UNAVAILABLE');
});

test('fetchHubCandlesWithBackup filters trailing open candle (isClosed: false) and preserves non-USDT symbol identity', async () => {
  const tfMs = 900_000;
  const baseOpen = Math.floor(Date.now() / tfMs) * tfMs;
  const now = baseOpen + 60_000;
  const closed = Array.from({ length: 210 }, (_, i) => {
    const openTime = baseOpen - (210 - i) * tfMs;
    return {
      symbol: 'BTCUSDT',
      timeframe: '15m',
      provider: 'OKX',
      openTime,
      closeTime: openTime + tfMs - 1,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 1000,
      isClosed: true,
      sourceTimestamp: now - 5_000,
    };
  });
  const openTrailing = {
    symbol: 'BTCUSDT',
    timeframe: '15m',
    provider: 'OKX',
    openTime: baseOpen,
    closeTime: baseOpen + tfMs - 1,
    open: 100.5,
    high: 102,
    low: 100,
    close: 101.5,
    volume: 200,
    isClosed: false,
    sourceTimestamp: now + 500, // slight clock skew within 10s
  };

  let requestedUrl = '';
  const okRes = await fetchHubCandlesWithBackup('BTC-USDT-SWAP', '15m', 210, {
    primaryBaseUrl: 'https://hub.example.com',
    apiKey: 'seh_test',
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({
        ok: true,
        provider: 'OKX',
        fromCache: false,
        crossValidated: false,
        deviationPct: null,
        candles: [...closed, openTrailing],
      }), { status: 200 });
    },
  }, { forceRefresh: true });
  assert.ok(requestedUrl.includes('symbol=BTCUSDT'));
  assert.ok(requestedUrl.includes('limit=211'));
  assert.equal(okRes?.candles.length, 210);
  assert.equal(okRes?.candles.at(-1)?.openTime, closed.at(-1)?.openTime);

  // Non-USDT symbol (BTCUSDC) must not accept BTCUSDT candles
  const mismatchDiags = [];
  const mismatchRes = await fetchHubCandlesWithBackup('BTCUSDC', '15m', 210, {
    primaryBaseUrl: 'https://hub.example.com',
    apiKey: 'seh_test',
    fetchImpl: async (url) => {
      assert.ok(String(url).includes('symbol=BTCUSDC'));
      return new Response(JSON.stringify({
        ok: true,
        provider: 'OKX',
        fromCache: false,
        crossValidated: false,
        deviationPct: null,
        candles: closed, // BTCUSDT instead of BTCUSDC
      }), { status: 200 });
    },
  }, { forceRefresh: true, onProviderDiagnostic: (d) => mismatchDiags.push(d) });
  assert.equal(mismatchRes, null);
  assert.equal(mismatchDiags[0]?.outcome, 'invalid_response');
});
