import assert from 'node:assert/strict';
import test from 'node:test';
import { binanceRateLimiter } from '../lib/binance-rate-limit.ts';
import { timeframeToMs } from '../lib/candle-cache.ts';
import {
  describeScannerCandidateProvenance,
  resolveSignalPersistenceTarget,
} from '../lib/scanner-provenance.ts';
import {
  BinanceWsKlineEngine,
  normalizeWsUsdtSymbols,
  parseBinanceKlineEvent,
} from '../lib/ws-kline-engine.ts';

function createMockWebSocketClass() {
  return class MockWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    static instances = [];
    readyState = MockWebSocket.CONNECTING;
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;

    constructor(url) {
      this.url = url;
      MockWebSocket.instances.push(this);
    }

    open() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.({});
    }

    close() {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({});
    }

    emit(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
  };
}

test('WS kline engine lifecycle runs independently of REST circuit breaker OPEN state and prevents duplicate start teardown', () => {
  const originalWebSocket = globalThis.WebSocket;
  const MockWebSocket = createMockWebSocketClass();
  globalThis.WebSocket = MockWebSocket;
  const engine = new BinanceWsKlineEngine();

  try {
    binanceRateLimiter.reset();
    binanceRateLimiter.trip({ statusCode: 403, reason: 'Binance API 403' });
    assert.equal(binanceRateLimiter.getStatus().state, 'OPEN');

    const symbols = normalizeWsUsdtSymbols(['BTCUSDT', 'btcusdt', 'BTCUSDC', 'ETHUSDT', 'BTCUSD_PERP']);
    assert.deepEqual(symbols, ['BTCUSDT', 'ETHUSDT']);

    engine.start(symbols, '15m');
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(MockWebSocket.instances[0].url.startsWith('wss://fstream.binance.com/market/stream?streams='), true);
    assert.equal(engine.getHealth().source, 'BINANCE_USDM_WS');
    assert.equal(engine.getHealth().state, 'CONNECTING');
    assert.deepEqual(engine.getHealth().subscribedSymbols, ['BTCUSDT', 'ETHUSDT']);

    MockWebSocket.instances[0].open();
    assert.equal(engine.getHealth().state, 'CONNECTED');
    assert.equal(engine.getHealth().activeConnections, 1);

    // Idempotent start with identical symbols/timeframe must not recreate sockets
    engine.start(['BTCUSDT', 'ETHUSDT'], '15m');
    assert.equal(MockWebSocket.instances.length, 1);
  } finally {
    engine.stop();
    binanceRateLimiter.reset();
    globalThis.WebSocket = originalWebSocket;
  }
});

test('WS kline engine accepts validated closed candles, rejects open/duplicate/invalid candles, and detects stale feeds', () => {
  const originalWebSocket = globalThis.WebSocket;
  const MockWebSocket = createMockWebSocketClass();
  globalThis.WebSocket = MockWebSocket;
  const engine = new BinanceWsKlineEngine();

  try {
    const tfMs = timeframeToMs('15m');
    const baseOpen = Math.floor(Date.now() / tfMs) * tfMs - tfMs * 3;
    const received = [];
    engine.start(['BTCUSDT'], '15m', (sym, tf, candle) => received.push({ sym, tf, candle }));
    const ws = MockWebSocket.instances[0];
    ws.open();

    // Open candle (x: false) must be ignored
    ws.emit({
      data: {
        e: 'kline',
        s: 'BTCUSDT',
        k: { t: baseOpen, T: baseOpen + tfMs - 1, i: '15m', o: '95000', h: '95200', l: '94900', c: '95100', v: '12', x: false },
      },
    });
    assert.equal(engine.getHealth().closedCandlesReceived, 0);
    assert.equal(received.length, 0);

    // Malformed candle (high < low) rejected by parser
    assert.equal(
      parseBinanceKlineEvent({
        e: 'kline',
        s: 'BTCUSDT',
        k: { t: baseOpen, T: baseOpen + tfMs - 1, i: '15m', o: '95000', h: '94000', l: '94900', c: '95100', v: '12', x: true },
      }),
      null,
    );

    // Valid closed candle (x: true) accepted
    ws.emit({
      data: {
        e: 'kline',
        s: 'BTCUSDT',
        k: { t: baseOpen, T: baseOpen + tfMs - 1, i: '15m', o: '95000', h: '95200', l: '94900', c: '95100', v: '12', x: true },
      },
    });
    assert.equal(engine.getHealth().closedCandlesReceived, 1);
    assert.ok(engine.getHealth().lastClosedCandleAt !== null);
    assert.equal(received.length, 1);

    // Duplicate openTime rejected
    ws.emit({
      data: {
        e: 'kline',
        s: 'BTCUSDT',
        k: { t: baseOpen, T: baseOpen + tfMs - 1, i: '15m', o: '95000', h: '95200', l: '94900', c: '95150', v: '15', x: true },
      },
    });
    assert.equal(engine.getHealth().closedCandlesReceived, 1);

    // Non-USDT symbol rejected
    ws.emit({
      data: {
        e: 'kline',
        s: 'ETHUSDC',
        k: { t: baseOpen, T: baseOpen + tfMs - 1, i: '15m', o: '3500', h: '3520', l: '3490', c: '3510', v: '10', x: true },
      },
    });
    assert.equal(engine.getHealth().closedCandlesReceived, 1);

    // Stale feed detection when lastMessageAt exceeds 30s
    const healthNow = engine.getHealth();
    assert.equal(engine.getHealth((healthNow.lastMessageAt ?? Date.now()) + 35_000).state, 'STALE');
  } finally {
    engine.stop();
    globalThis.WebSocket = originalWebSocket;
  }
});

test('WS kline engine reconnects and exposes closed BINANCE_USDM_WS candles while alternative providers stay research-only', async () => {
  const originalWebSocket = globalThis.WebSocket;
  const MockWebSocket = createMockWebSocketClass();
  globalThis.WebSocket = MockWebSocket;
  const engine = new BinanceWsKlineEngine();

  try {
    const tfMs = timeframeToMs('15m');
    const alignedOpen = Math.floor(Date.now() / tfMs) * tfMs - tfMs * 3;
    engine.start(['SOLUSDT'], '15m');
    MockWebSocket.instances[0].open();

    // Close socket to trigger reconnect
    MockWebSocket.instances[0].close();
    assert.equal(engine.getHealth().state, 'RECONNECTING');
    await new Promise((resolve) => setTimeout(resolve, 3_100));
    assert.equal(MockWebSocket.instances.length, 2);
    MockWebSocket.instances[1].open();
    assert.equal(engine.getHealth().state, 'CONNECTED');

    // Emit 3 closed candles
    for (let i = 0; i < 3; i += 1) {
      const openTime = alignedOpen + i * tfMs;
      MockWebSocket.instances[1].emit({
        data: {
          e: 'kline',
          s: 'SOLUSDT',
          k: {
            t: openTime,
            T: openTime + tfMs - 1,
            i: '15m',
            o: '150',
            h: '152',
            l: '149',
            c: String(150 + i),
            v: '500',
            x: true,
          },
        },
      });
    }

    const wsCandles = engine.getClosedCandles('SOLUSDT', '15m', 3);
    assert.equal(wsCandles.length, 3);
    assert.equal(wsCandles[2].close, 152);

    // Provenance verification: BINANCE_USDM_WS is execution-eligible; BYBIT/OKX/GATEIO remain false
    assert.equal(resolveSignalPersistenceTarget('BINANCE_USDM_WS').executable, true);
    assert.equal(resolveSignalPersistenceTarget('BINANCE_USDM_WS').exchange, 'BINANCE');
    assert.equal(describeScannerCandidateProvenance('BINANCE_USDM_WS').executionEligible, true);

    for (const alt of ['BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC']) {
      assert.equal(resolveSignalPersistenceTarget(alt).executable, false);
      assert.equal(describeScannerCandidateProvenance(alt).executionEligible, false);
    }
  } finally {
    engine.stop();
    globalThis.WebSocket = originalWebSocket;
  }
});
