import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fetchSignalCandles } from '../lib/social-automation/chart-data.ts';
import { binanceRateLimiter } from '../lib/binance-rate-limit.ts';

test('Square preview passes saved templates and health counts reserved+published+unknown quota', () => {
  const preview = fs.readFileSync('app/api/admin/square/preview/route.ts', 'utf8');
  assert.match(preview, /s\.templates/);
  assert.match(preview, /item\.templates \?\? \{\}/);
  assert.match(preview, /chartError/);

  const health = fs.readFileSync('app/api/admin/square/health/route.ts', 'utf8');
  assert.match(health, /posts_reserved/);
  assert.match(health, /posts_published/);
  assert.match(health, /posts_unknown/);

  const widthMigration = fs.readFileSync(
    'supabase/migrations/202612020001_square_publishing_mode_width.sql',
    'utf8',
  );
  assert.match(widthMigration, /ALTER COLUMN publishing_mode TYPE VARCHAR\(32\)/);
});

test('fetchSignalCandles fails over to Bybit when Binance endpoints return 451/400', async () => {
  const requestedHosts = [];
  const candles = await fetchSignalCandles('BILLUSDT', '15m', 20, 10000000, async (url) => {
    const parsed = new URL(url);
    requestedHosts.push(parsed.hostname);
    if (parsed.hostname === 'fapi.binance.com') {
      return new Response('geo-blocked', { status: 451 });
    }
    if (parsed.hostname === 'demo-fapi.binance.com') {
      return new Response('invalid symbol', { status: 400 });
    }
    return Response.json({
      retCode: 0,
      retMsg: 'OK',
      result: {
        list: [
          ['2000000', '102', '105', '101', '104', '200'],
          ['1000000', '100', '103', '99', '102', '150'],
        ],
      },
    });
  });

  assert.deepEqual(requestedHosts, ['fapi.binance.com', 'demo-fapi.binance.com', 'api.bybit.com']);
  assert.equal(candles.length, 2);
  assert.equal(candles[0].openTime, 1000000);
  assert.equal(candles[1].openTime, 2000000);
});

test('fetchSignalCandles fails over to demo-fapi/Bybit even when Binance 418 cooldown is active', async () => {
  binanceRateLimiter.trip(418, '60', 'Test 418 cooldown', Date.now());
  try {
    const requestedHosts = [];
    const candles = await fetchSignalCandles('BNBUSDT', '15m', 20, 10000000, async (url) => {
      const parsed = new URL(url);
      requestedHosts.push(parsed.hostname);
      return Response.json([
        [1000000, '600', '605', '598', '603', '100', 1899999],
        [1900000, '603', '608', '601', '606', '120', 2799999],
      ]);
    });
    assert.deepEqual(requestedHosts, ['demo-fapi.binance.com']);
    assert.equal(candles.length, 2);
  } finally {
    binanceRateLimiter.reset();
  }
});
