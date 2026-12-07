import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cashtagForSymbol,
  buildHashtags,
} from '../lib/social-automation/hashtags.ts';
import {
  directionAwareMovement,
  formatPrice,
  renderSquareTemplate,
} from '../lib/social-automation/templates.ts';
import {
  clearSymbolPrecisionCache,
  resolveSymbolPrecision,
  setCachedSymbolPrecision,
} from '../lib/social-automation/symbol-precision.ts';
import { createSignalChartSvg } from '../lib/social-automation/charts/chart-generator.ts';
import {
  nextSquarePublishingWindow,
  normalizeSquarePublishingSchedule,
} from '../lib/social-automation/schedule.ts';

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
  assert.equal(formatPrice('ETHUSDT', '0.123456789012'), '0.123456789012');
  assert.equal(formatPrice('BTCUSDT', '95000.123456780000'), '95000.12345678');
});

test('custom templates interpolate supported values and retain mandatory market-safety copy', () => {
  const text = renderSquareTemplate({
    publicSignalId: 'SE-FIXTURE',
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
    generatedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2026-12-01T01:00:00.000Z',
    marketObservationOnly: true,
  }, 'ENTRY_READY', ['#Global'], true, {
    eventTemplates: { ENTRY_READY: '{{symbol}} {{side}} @ {{entryPrice}} {{signalId}}' },
    strategyHashtags: { STANDARD: ['#Standard'] },
    eventHashtags: { ENTRY_READY: ['#Entry'] },
  });
  assert.match(text, /BTC LONG @ 95000 SE-FIXTURE/);
  assert.match(text, /Awaiting entry/);
  for (const tag of ['#Global', '#SmartExit', '#ETHcryptohub', '$BTC', '#Standard', '#Entry']) {
    assert.ok(text.includes(tag), `Expected rendered template to include ${tag}.`);
  }
});

test('publishing schedule honors IANA time zones and legacy always-on settings', () => {
  const schedule = { enabled: true, daysOfWeek: [1], startHour: 9, endHour: 17 };
  assert.equal(nextSquarePublishingWindow({ '24x7': true }, new Date('2026-03-02T12:00:00.000Z')), null);
  assert.equal(nextSquarePublishingWindow(schedule, new Date('2026-03-02T12:00:00.000Z')), null);
  assert.equal(
    nextSquarePublishingWindow(schedule, new Date('2026-03-02T18:00:00.000Z'))?.toISOString(),
    '2026-03-09T09:00:00.000Z',
  );
  assert.throws(() => normalizeSquarePublishingSchedule({
    enabled: true, daysOfWeek: [], startHour: 17, endHour: 9,
  }), /schedule settings are invalid/);
  const sydneySchedule = { ...schedule, timeZone: 'Australia/Sydney' };
  assert.equal(nextSquarePublishingWindow(sydneySchedule, new Date('2026-03-02T00:00:00.000Z')), null);
  assert.equal(
    nextSquarePublishingWindow(sydneySchedule, new Date('2026-03-02T18:00:00.000Z'))?.toISOString(),
    '2026-03-08T22:00:00.000Z',
  );
  assert.equal(nextSquarePublishingWindow({
    enabled: true, daysOfWeek: [0], startHour: 2, endHour: 4, timeZone: 'America/New_York',
  }, new Date('2026-03-08T05:30:00.000Z'))?.toISOString(), '2026-03-15T06:00:00.000Z');
  assert.throws(() => normalizeSquarePublishingSchedule({
    ...schedule, timeZone: 'Not/A_Timezone',
  }), /schedule settings are invalid/);
});

test('public Square templates strip all Demo/Testing labels and use concise market analysis disclaimer', () => {
  const base = {
    publicSignalId: 'SE-PUBLIC-1',
    symbol: 'BTCUSDT',
    side: 'LONG',
    strategy: 'STANDARD',
    timeframe: '15m',
    entryPrice: '95000',
    entryZoneLow: '94900',
    entryZoneHigh: '95100',
    tp1: '95750',
    tp2: '96500',
    tp3: '97500',
    stopLoss: '94000',
    generatedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2026-12-01T01:00:00.000Z',
    marketObservationOnly: true,
    demoMode: true,
    environmentLabel: 'DEMO / Testing',
    fixtureLabel: 'Testing Mode',
    qualityScore: 88,
    riskReward: 2.5,
  };

  for (const eventType of ['ENTRY_READY', 'ENTRY_TRIGGERED', 'TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'SL_HIT']) {
    const post = renderSquareTemplate(base, eventType, ['#SmartExit'], true);
    assert.doesNotMatch(post, /DEMO\s*\/\s*Testing|Demo\/testing|Demo Mode|Testing Mode|Mode:/i);
    assert.match(post, /Automated market analysis\. Manage your own risk\./);
    assert.match(post, /Pair: BTCUSDT \(BULLISH\)/);
  }

  const customPost = renderSquareTemplate(base, 'ENTRY_READY', ['#SmartExit'], true, {
    eventTemplates: { ENTRY_READY: '{{symbol}} {{side}} {{environment}} @ {{entryPrice}}' },
  });
  assert.doesNotMatch(customPost, /DEMO\s*\/\s*Testing|Demo\/testing|Demo Mode|Testing Mode|Mode:/i);
  assert.match(customPost, /Automated market analysis\. Manage your own risk\./);
});

test('Binance symbol price precision formats post and chart prices cleanly without trailing noise', async () => {
  clearSymbolPrecisionCache();
  try {
    const precision = await resolveSymbolPrecision('PIPPINUSDT', async () => new Response(JSON.stringify({
      symbols: [
        {
          symbol: 'PIPPINUSDT',
          pricePrecision: 5,
          filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.00001000' }],
        },
        {
          symbol: 'BTCUSDT',
          pricePrecision: 2,
          filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.10' }],
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    assert.deepEqual(precision, { tickSize: '0.00001000', pricePrecision: 5 });
    assert.equal(formatPrice('PIPPINUSDT', '0.008049772164'), '0.00805');
    assert.equal(formatPrice('PIPPINUSDT', '0.0078900000'), '0.00789');
    assert.equal(formatPrice('BTCUSDT', '95000.00'), '95000');

    const post = renderSquareTemplate({
      publicSignalId: 'SE-PREC-1',
      symbol: 'PIPPINUSDT',
      side: 'LONG',
      strategy: 'STANDARD',
      timeframe: '15m',
      entryPrice: '0.008049772164',
      entryZoneLow: '0.00800000',
      entryZoneHigh: '0.00810000',
      tp1: '0.00825000',
      tp2: '0.00850000',
      tp3: '0.00880000',
      stopLoss: '0.00789000',
      generatedAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-01T01:00:00.000Z',
      marketObservationOnly: true,
    }, 'ENTRY_READY', ['#SmartExit'], true);

    assert.match(post, /Entry: 0\.00805/);
    assert.match(post, /TP1: 0\.00825/);
    assert.match(post, /TP2: 0\.0085/);
    assert.match(post, /TP3: 0\.0088/);
    assert.match(post, /SL: 0\.00789/);
    assert.doesNotMatch(post, /0\.008049772164/);

    setCachedSymbolPrecision('PIPPINUSDT', { tickSize: '0.00001000', pricePrecision: 5 });
    const svg = createSignalChartSvg({
      publicSignalId: 'SE-PREC-1',
      symbol: 'PIPPINUSDT',
      side: 'LONG',
      strategy: 'STANDARD',
      timeframe: '15m',
      entryPrice: '0.008049772164',
      entryZoneLow: '0.00800000',
      entryZoneHigh: '0.00810000',
      tp1: '0.00825000',
      tp2: '0.00850000',
      tp3: '0.00880000',
      stopLoss: '0.00789000',
      generatedAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-01T01:00:00.000Z',
      marketObservationOnly: true,
      demoMode: true,
      environmentLabel: 'DEMO / Testing',
    }, [
      { openTime: Date.UTC(2026, 11, 1, 0, 0), closeTime: Date.UTC(2026, 11, 1, 0, 14), open: 0.0079, high: 0.0081, low: 0.00785, close: 0.00805, volume: 1000 },
      { openTime: Date.UTC(2026, 11, 1, 0, 15), closeTime: Date.UTC(2026, 11, 1, 0, 29), open: 0.00805, high: 0.0082, low: 0.008, close: 0.00815, volume: 1200 },
    ]);
    assert.match(svg, /ENTRY 0\.00805/);
    assert.match(svg, /SL 0\.00789/);
    assert.doesNotMatch(svg, /0\.008049772164/);
    assert.doesNotMatch(svg, /DEMO\s*\/\s*Testing/i);
  } finally {
    clearSymbolPrecisionCache();
  }
});
