import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RollingCandleCache,
  MINIMUM_INDICATOR_WARMUP,
  detectCandleGaps,
  sharedCandleCache,
  timeframeToMs,
} from '../lib/candle-cache.ts';
import { binanceRateLimiter } from '../lib/binance-rate-limit.ts';
import { BinanceWsKlineEngine, partitionStreams, parseBinanceKlineEvent } from '../lib/ws-kline-engine.ts';

function buildCandles(count, intervalMs, endOpenTime) {
  const start = endOpenTime - (count - 1) * intervalMs;
  return Array.from({ length: count }, (_, i) => {
    const openTime = start + i * intervalMs;
    return {
      openTime,
      high: 105,
      low: 95,
      close: 100 + (i % 5),
      volume: 1000,
      closeTime: openTime + intervalMs - 1,
    };
  });
}

test('RollingCandleCache retains 210+ warm-up history and supports incremental closed-candle updates', () => {
  const cache = new RollingCandleCache();
  const intervalMs = timeframeToMs('15m');
  const now = 1_795_700_000_000;
  const alignedOpen = Math.floor(now / intervalMs) * intervalMs - intervalMs;
  const history = buildCandles(250, intervalMs, alignedOpen);

  cache.setHistory('BINANCE', 'BTCUSDT', '15m', history, now);
  const initial = cache.assess('BINANCE', 'BTCUSDT', '15m', now, false);
  assert.equal(initial.status, 'FRESH_LIVE');
  assert.ok(initial.candles.length >= MINIMUM_INDICATOR_WARMUP);
  assert.equal(initial.hasGaps, false);

  // Incremental closed candle
  const nextOpen = alignedOpen + intervalMs;
  const updated = cache.upsertClosedCandle(
    'BINANCE',
    'BTCUSDT',
    '15m',
    { openTime: nextOpen, high: 108, low: 99, close: 106, volume: 1500, closeTime: nextOpen + intervalMs - 1 },
    nextOpen + intervalMs,
  );
  assert.equal(updated, true);

  const afterWs = cache.assess('BINANCE', 'BTCUSDT', '15m', nextOpen + intervalMs, false);
  assert.equal(afterWs.status, 'FRESH_LIVE');
  assert.equal(afterWs.source, 'WS_INCREMENTAL');
  assert.equal(afterWs.candles.at(-1).close, 106);

  // Out-of-order older candle must be rejected
  const staleInsert = cache.upsertClosedCandle(
    'BINANCE',
    'BTCUSDT',
    '15m',
    { openTime: alignedOpen - intervalMs, high: 100, low: 90, close: 95, volume: 100, closeTime: alignedOpen - 1 },
    nextOpen + intervalMs,
  );
  assert.equal(staleInsert, false);
});

test('RollingCandleCache detects gaps and marks stale data as STALE', () => {
  const cache = new RollingCandleCache();
  const intervalMs = timeframeToMs('15m');
  const now = 1_795_700_000_000;
  const alignedOpen = Math.floor(now / intervalMs) * intervalMs - intervalMs;
  const history = buildCandles(220, intervalMs, alignedOpen);
  // Remove candle near the end to introduce a 2x interval gap
  history.splice(210, 1);
  assert.equal(detectCandleGaps(history, intervalMs), true);

  cache.setHistory('BINANCE', 'ETHUSDT', '15m', history, now);
  const assessed = cache.assess('BINANCE', 'ETHUSDT', '15m', now, false);
  assert.equal(assessed.status, 'STALE');
  assert.equal(assessed.hasGaps, true);
});

test('RollingCandleCache distinguishes MISSING vs COOLDOWN', () => {
  const cache = new RollingCandleCache();
  assert.equal(cache.assess('BINANCE', 'SOLUSDT', '15m', Date.now(), false).status, 'MISSING');
  assert.equal(cache.assess('BINANCE', 'SOLUSDT', '15m', Date.now(), true).status, 'COOLDOWN');
});

test('WS kline engine partitions streams <= 180 per connection and parses closed candles', () => {
  const symbols = Array.from({ length: 400 }, (_, i) => `SYM${i}USDT`);
  const partitions = partitionStreams(symbols, '15m');
  assert.equal(partitions.length, 3);
  assert.equal(partitions[0].length, 180);
  assert.equal(partitions[1].length, 180);
  assert.equal(partitions[2].length, 40);

  const parsed = parseBinanceKlineEvent({
    stream: 'btcusdt@kline_15m',
    data: {
      e: 'kline',
      s: 'BTCUSDT',
      k: { t: 1700000000000, T: 1700000899999, i: '15m', o: '95000', h: '95500', l: '94900', c: '95200', v: '123.4', x: true },
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.symbol, 'BTCUSDT');
  assert.equal(parsed.isClosed, true);
  assert.equal(parsed.candle.close, 95200);
});

test('WS kline engine reconnects all stream partitions when one connection drops and caches closed candles', async () => {
  const originalWebSocket = globalThis.WebSocket;

  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];
    readyState = MockWebSocket.OPEN;
    onmessage = null;
    onerror = null;
    onclose = null;

    constructor(url) {
      this.url = url;
      MockWebSocket.instances.push(this);
    }

    close() {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({});
    }

    emit(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
  }

  globalThis.WebSocket = MockWebSocket;

  const engine = new BinanceWsKlineEngine();
  const symbol = `WSRECOVERY${Date.now()}USDT`;
  try {
    binanceRateLimiter.reset();
    const now = Date.now();
    const intervalMs = timeframeToMs('15m');
    const alignedOpen = Math.floor(now / intervalMs) * intervalMs - intervalMs;
    sharedCandleCache.setHistory('BINANCE', symbol, '15m', buildCandles(2, intervalMs, alignedOpen), now);
    engine.start(Array.from({ length: 200 }, (_, index) => `TEST${index}USDT`), '15m');
    assert.equal(MockWebSocket.instances.length, 2);

    MockWebSocket.instances[0].close();
    assert.equal(engine.getHealth().state, 'RECONNECTING');
    await new Promise((resolve) => setTimeout(resolve, 3_100));
    assert.equal(MockWebSocket.instances.length, 4);
    assert.equal(engine.getHealth().activeConnections, 2);
    assert.equal(engine.getHealth().subscribedStreams, 200);

    MockWebSocket.instances[2].emit({
      data: {
        e: 'kline',
        s: symbol,
        k: {
          t: alignedOpen + intervalMs,
          T: alignedOpen + intervalMs * 2 - 1,
          i: '15m',
          o: '10',
          h: '12',
          l: '9',
          c: '11',
          v: '100',
          x: true,
        },
      },
    });
    const cached = sharedCandleCache.assess('BINANCE', symbol, '15m', Date.now(), false, 1);
    assert.equal(cached.source, 'WS_INCREMENTAL');
    assert.equal(cached.candles.at(-1).close, 11);
  } finally {
    engine.stop();
    binanceRateLimiter.reset();
    globalThis.WebSocket = originalWebSocket;
  }
});
