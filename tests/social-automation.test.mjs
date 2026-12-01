import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cashtagForSymbol,
  buildHashtags,
} from '../../Ethcryptohub-square/lib/social-automation/hashtags.ts';
import {
  directionAwareMovement,
  formatPrice,
  renderSquareTemplate,
} from '../../Ethcryptohub-square/lib/social-automation/templates.ts';
import {
  nextSquarePublishingWindow,
  normalizeSquarePublishingSchedule,
} from '../../Ethcryptohub-square/lib/social-automation/schedule.ts';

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
