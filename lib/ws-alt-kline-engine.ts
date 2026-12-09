import { sharedCandleCache, type CachedCandle, type CandleTimeframe } from './candle-cache';

export type AltWsProvider = 'BYBIT' | 'OKX';
export type AltWsState = 'CONNECTED' | 'CONNECTING' | 'RECONNECTING' | 'DISCONNECTED';

export interface AltWsHealth {
  provider: AltWsProvider;
  state: AltWsState;
  activeConnections: number;
  subscribedStreams: number;
  lastMessageAt: number | null;
  klinesReceived: number;
  closedCandlesReceived: number;
  failoverCount: number;
  error: string | null;
}

function tfMs(timeframe: CandleTimeframe): number {
  switch (timeframe) {
    case '1m': return 60_000;
    case '3m': return 180_000;
    case '5m': return 300_000;
    case '15m': return 900_000;
    case '1h': return 3_600_000;
    case '4h': return 14_400_000;
  }
}

export function parseAltWsKline(
  provider: AltWsProvider,
  payload: unknown,
  timeframe: CandleTimeframe,
): { symbol: string; isClosed: boolean; candle: CachedCandle } | null {
  if (!payload || typeof payload !== 'object') return null;
  const intervalMs = tfMs(timeframe);

  if (provider === 'BYBIT') {
    const msg = payload as { topic?: string; data?: Array<Record<string, unknown>> };
    if (!msg.topic?.startsWith('kline.') || !Array.isArray(msg.data) || msg.data.length === 0) return null;
    const symbol = msg.topic.split('.').at(-1)?.toUpperCase();
    const k = msg.data[0]!;
    const openTime = Number(k.start);
    const closeTime = Number(k.end ?? openTime + intervalMs - 1);
    const high = Number(k.high);
    const low = Number(k.low);
    const close = Number(k.close);
    const volume = Number(k.volume);
    if (!symbol || ![openTime, closeTime, high, low, close, volume].every(Number.isFinite) || close <= 0 || high < low) {
      return null;
    }
    return {
      symbol,
      isClosed: Boolean(k.confirm),
      candle: { openTime, closeTime, high, low, close, volume },
    };
  }

  // OKX
  const msg = payload as { arg?: { channel?: string; instId?: string }; data?: unknown[][] };
  if (!msg.arg?.channel?.startsWith('candle') || !msg.arg.instId || !Array.isArray(msg.data) || msg.data.length === 0) {
    return null;
  }
  const inst = msg.arg.instId.toUpperCase();
  const base = inst.split('-')[0];
  const symbol = `${base}USDT`;
  const row = msg.data[0]!;
  if (!Array.isArray(row) || row.length < 6) return null;
  const openTime = Number(row[0]);
  const high = Number(row[2]);
  const low = Number(row[3]);
  const close = Number(row[4]);
  const volume = Number(row[5]);
  const closeTime = openTime + intervalMs - 1;
  const isClosed = String(row[8] ?? '0') === '1';
  if (![openTime, closeTime, high, low, close, volume].every(Number.isFinite) || close <= 0 || high < low) {
    return null;
  }
  return {
    symbol,
    isClosed,
    candle: { openTime, closeTime, high, low, close, volume },
  };
}

export class AlternativeWsKlineEngine {
  private ws: WebSocket | null = null;
  private provider: AltWsProvider = 'BYBIT';
  private state: AltWsState = 'DISCONNECTED';
  private subscribedStreams = 0;
  private lastMessageAt: number | null = null;
  private klinesReceived = 0;
  private closedCandlesReceived = 0;
  private failoverCount = 0;
  private error: string | null = null;
  private running = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  getHealth(): AltWsHealth {
    return {
      provider: this.provider,
      state: this.state,
      activeConnections: this.ws && this.ws.readyState === WebSocket.OPEN ? 1 : 0,
      subscribedStreams: this.subscribedStreams,
      lastMessageAt: this.lastMessageAt,
      klinesReceived: this.klinesReceived,
      closedCandlesReceived: this.closedCandlesReceived,
      failoverCount: this.failoverCount,
      error: this.error,
    };
  }

  start(
    symbols: readonly string[],
    timeframe: CandleTimeframe,
    preferredProvider: AltWsProvider = 'BYBIT',
    onKline?: (symbol: string, timeframe: CandleTimeframe, candle: CachedCandle, isClosed: boolean, provider: AltWsProvider) => void,
  ): void {
    this.stop();
    if (typeof WebSocket === 'undefined' || symbols.length === 0) return;

    this.running = true;
    this.provider = preferredProvider;
    this.state = 'CONNECTING';
    this.error = null;
    const bounded = symbols.slice(0, 100);

    const url = preferredProvider === 'BYBIT'
      ? 'wss://stream.bybit.com/v5/public/linear'
      : 'wss://ws.okx.com:8443/ws/v5/business';

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (!this.running) return;
      this.state = 'CONNECTED';
      this.subscribedStreams = bounded.length;
      if (preferredProvider === 'BYBIT') {
        const bybitTf: Record<CandleTimeframe, string> = { '1m': '1', '3m': '3', '5m': '5', '15m': '15', '1h': '60', '4h': '240' };
        const args = bounded.map((s) => `kline.${bybitTf[timeframe]}.${s.toUpperCase()}`);
        for (let i = 0; i < args.length; i += 10) {
          ws.send(JSON.stringify({ op: 'subscribe', args: args.slice(i, i + 10) }));
        }
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'ping' }));
        }, 20_000);
      } else {
        const okxBar: Record<CandleTimeframe, string> = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H' };
        const args = bounded.map((s) => {
          const base = s.toUpperCase().endsWith('USDT') ? s.toUpperCase().slice(0, -4) : s.toUpperCase();
          return { channel: `candle${okxBar[timeframe]}`, instId: `${base}-USDT-SWAP` };
        });
        for (let i = 0; i < args.length; i += 20) {
          ws.send(JSON.stringify({ op: 'subscribe', args: args.slice(i, i + 20) }));
        }
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send('ping');
        }, 20_000);
      }
    };

    ws.onmessage = (event) => {
      const text = typeof event.data === 'string' ? event.data : String(event.data);
      if (text === 'pong') return;
      this.lastMessageAt = Date.now();
      try {
        const parsed = JSON.parse(text);
        const kline = parseAltWsKline(preferredProvider, parsed, timeframe);
        if (kline) {
          this.klinesReceived += 1;
          if (kline.isClosed) {
            this.closedCandlesReceived += 1;
            sharedCandleCache.upsertClosedCandle('BINANCE', kline.symbol, timeframe, kline.candle, this.lastMessageAt);
          }
          onKline?.(kline.symbol, timeframe, kline.candle, kline.isClosed, preferredProvider);
        }
      } catch {
        // Ignore non-JSON frames
      }
    };

    ws.onerror = () => {
      this.error = `${preferredProvider} WebSocket error.`;
    };

    ws.onclose = () => {
      if (!this.running) return;
      const nextProvider: AltWsProvider = preferredProvider === 'BYBIT' ? 'OKX' : 'BYBIT';
      this.failoverCount += 1;
      this.state = 'RECONNECTING';
      setTimeout(() => {
        if (this.running) {
          this.start(symbols, timeframe, nextProvider, onKline);
        }
      }, 2000);
    };
  }

  stop(): void {
    this.running = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.subscribedStreams = 0;
    this.state = 'DISCONNECTED';
  }
}
