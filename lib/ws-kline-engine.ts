import { sharedCandleCache, timeframeToMs, type CachedCandle, type CandleTimeframe } from './candle-cache';

export type WsEngineState =
  | 'CONNECTED'
  | 'CONNECTING'
  | 'RECONNECTING'
  | 'STALE'
  | 'DISCONNECTED'
  | 'COOLDOWN';

export interface WsEngineHealth {
  source: 'BINANCE_USDM_WS';
  state: WsEngineState;
  activeConnections: number;
  subscribedStreams: number;
  subscribedSymbols: string[];
  lastMessageAt: number | null;
  lastClosedCandleAt: number | null;
  closedCandlesReceived: number;
  reconnectCount: number;
  error: string | null;
}

const MAX_STREAMS_PER_CONNECTION = 180; // Safely below Binance Futures 200-stream limit
const STALE_THRESHOLD_MS = 30_000;
const BASE_RECONNECT_MS = 3_000;
const MAX_RECONNECT_MS = 60_000;
const MAX_WS_CANDLES_PER_SYMBOL = 250;
const CANONICAL_USDT_SYMBOL_RE = /^[A-Z0-9\p{Script=Han}]{1,32}USDT$/u;

export function partitionStreams(symbols: readonly string[], timeframe: CandleTimeframe): string[][] {
  const streams = symbols.map((s) => `${s.toLowerCase()}@kline_${timeframe}`);
  const chunks: string[][] = [];
  for (let i = 0; i < streams.length; i += MAX_STREAMS_PER_CONNECTION) {
    chunks.push(streams.slice(i, i + MAX_STREAMS_PER_CONNECTION));
  }
  return chunks;
}

export function normalizeWsUsdtSymbols(symbols: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of symbols) {
    const sym = raw.trim().toUpperCase();
    if (CANONICAL_USDT_SYMBOL_RE.test(sym)) {
      unique.add(sym);
    }
  }
  return [...unique];
}

export function parseBinanceKlineEvent(payload: unknown): {
  symbol: string;
  timeframe: CandleTimeframe;
  isClosed: boolean;
  candle: CachedCandle;
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as { data?: unknown };
  const event = (root.data ?? payload) as {
    e?: string;
    s?: string;
    k?: {
      t?: number;
      T?: number;
      i?: string;
      o?: string;
      h?: string;
      l?: string;
      c?: string;
      v?: string;
      x?: boolean;
    };
  };
  if (event.e !== 'kline' || !event.s || !event.k) return null;
  const k = event.k;
  const timeframe = k.i as CandleTimeframe;
  if (!['1m', '3m', '5m', '15m', '1h', '4h'].includes(timeframe)) return null;

  const openTime = Number(k.t);
  const closeTime = Number(k.T);
  const open = Number(k.o);
  const high = Number(k.h);
  const low = Number(k.l);
  const close = Number(k.c);
  const volume = Number(k.v);
  if (
    ![openTime, closeTime, open, high, low, close, volume].every(Number.isFinite) ||
    openTime <= 0 ||
    closeTime <= openTime ||
    open <= 0 ||
    low <= 0 ||
    high < low ||
    close <= 0 ||
    volume < 0
  ) {
    return null;
  }

  return {
    symbol: event.s.toUpperCase(),
    timeframe,
    isClosed: Boolean(k.x),
    candle: { openTime, closeTime, high, low, close, volume },
  };
}

export class BinanceWsKlineEngine {
  private sockets: WebSocket[] = [];
  private state: WsEngineState = 'DISCONNECTED';
  private lastMessageAt: number | null = null;
  private lastClosedCandleAt: number | null = null;
  private closedCandlesReceived = 0;
  private reconnectCount = 0;
  private subscribedStreams = 0;
  private subscribedSymbols: string[] = [];
  private subscribedSymbolSet = new Set<string>();
  private activeTimeframe: CandleTimeframe = '15m';
  private error: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastClosedOpenTimeBySymbol = new Map<string, number>();
  private wsRollingCandles = new Map<string, CachedCandle[]>();
  private onClosedCandle?: (symbol: string, timeframe: CandleTimeframe, candle: CachedCandle) => void;

  getHealth(now = Date.now()): WsEngineHealth {
    const state =
      this.state === 'CONNECTED' &&
      this.lastMessageAt !== null &&
      now - this.lastMessageAt > STALE_THRESHOLD_MS
        ? 'STALE'
        : this.state;
    return {
      source: 'BINANCE_USDM_WS',
      state,
      activeConnections: this.sockets.filter((s) => s.readyState === WebSocket.OPEN).length,
      subscribedStreams: this.subscribedStreams,
      subscribedSymbols: [...this.subscribedSymbols],
      lastMessageAt: this.lastMessageAt,
      lastClosedCandleAt: this.lastClosedCandleAt,
      closedCandlesReceived: this.closedCandlesReceived,
      reconnectCount: this.reconnectCount,
      error: this.error,
    };
  }

  getClosedCandles(
    symbol: string,
    timeframe: CandleTimeframe,
    limit = 210,
    now = Date.now(),
    maxAgeMs = timeframeToMs(timeframe) * 2,
  ): CachedCandle[] {
    const key = `${symbol.trim().toUpperCase()}:${timeframe}`;
    const wsSeries = this.wsRollingCandles.get(key) ?? [];
    if (wsSeries.length >= limit) {
      const latest = wsSeries.at(-1);
      if (latest && latest.closeTime < now && now - latest.closeTime <= maxAgeMs) {
        return wsSeries.slice(-limit);
      }
    }
    const assessed = sharedCandleCache.assess('BINANCE', symbol.trim().toUpperCase(), timeframe, now, false, limit);
    if (
      (assessed.status === 'FRESH_LIVE' || assessed.status === 'VALID_CACHED') &&
      assessed.candles.length >= limit &&
      !assessed.hasGaps
    ) {
      const latest = assessed.candles.at(-1);
      if (latest && latest.closeTime < now && now - latest.closeTime <= maxAgeMs) {
        return assessed.candles.slice(-limit);
      }
    }
    return [];
  }

  start(
    symbols: readonly string[],
    timeframe: CandleTimeframe,
    onClosedCandle?: (symbol: string, timeframe: CandleTimeframe, candle: CachedCandle) => void,
  ): void {
    const normalizedSymbols = normalizeWsUsdtSymbols(symbols);
    if (
      this.running &&
      this.activeTimeframe === timeframe &&
      normalizedSymbols.length === this.subscribedSymbols.length &&
      normalizedSymbols.every((s, idx) => s === this.subscribedSymbols[idx]) &&
      (this.state === 'CONNECTED' || this.state === 'CONNECTING') &&
      this.sockets.length > 0 &&
      this.sockets.every((s) => s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING)
    ) {
      if (onClosedCandle) this.onClosedCandle = onClosedCandle;
      return;
    }

    this.stop();

    if (typeof WebSocket === 'undefined' || normalizedSymbols.length === 0) {
      this.state = 'DISCONNECTED';
      this.error = normalizedSymbols.length === 0 ? 'No eligible Binance USDT perpetual symbols.' : 'WebSocket unavailable in runtime.';
      return;
    }

    this.running = true;
    this.activeTimeframe = timeframe;
    this.subscribedSymbols = normalizedSymbols;
    this.subscribedSymbolSet = new Set(normalizedSymbols);
    this.onClosedCandle = onClosedCandle;
    const partitions = partitionStreams(normalizedSymbols, timeframe);
    this.subscribedStreams = normalizedSymbols.length;
    this.state = 'CONNECTING';
    this.error = null;

    for (const chunk of partitions) {
      const url = `wss://fstream.binance.com/market/stream?streams=${chunk.join('/')}`;
      try {
        const ws = new WebSocket(url);
        this.sockets.push(ws);

        ws.onopen = () => {
          if (!this.running) return;
          this.state = 'CONNECTED';
          this.reconnectCount = 0;
          this.error = null;
        };

        ws.onmessage = (msg) => {
          const now = Date.now();
          this.lastMessageAt = now;
          if (this.state !== 'CONNECTED') {
            this.state = 'CONNECTED';
            this.reconnectCount = 0;
            this.error = null;
          }
          try {
            const parsed = JSON.parse(typeof msg.data === 'string' ? msg.data : String(msg.data));
            const kline = parseBinanceKlineEvent(parsed);
            if (!kline || !kline.isClosed) return;
            if (kline.timeframe !== this.activeTimeframe) return;
            if (!CANONICAL_USDT_SYMBOL_RE.test(kline.symbol)) return;

            const dedupeKey = `${kline.symbol}:${kline.timeframe}`;
            const lastOpen = this.lastClosedOpenTimeBySymbol.get(dedupeKey);
            if (lastOpen !== undefined && kline.candle.openTime <= lastOpen) {
              return; // Reject duplicate or out-of-order closed candle
            }
            this.lastClosedOpenTimeBySymbol.set(dedupeKey, kline.candle.openTime);

            const existingSeries = this.wsRollingCandles.get(dedupeKey) ?? [];
            const nextSeries = [...existingSeries, kline.candle].slice(-MAX_WS_CANDLES_PER_SYMBOL);
            this.wsRollingCandles.set(dedupeKey, nextSeries);

            this.closedCandlesReceived += 1;
            this.lastClosedCandleAt = now;
            sharedCandleCache.upsertClosedCandle('BINANCE', kline.symbol, kline.timeframe, kline.candle, now);
            this.onClosedCandle?.(kline.symbol, kline.timeframe, kline.candle);
          } catch {
            // Ignore malformed frame
          }
        };

        ws.onerror = () => {
          this.error = 'Binance WebSocket stream error.';
        };

        ws.onclose = () => {
          if (!this.running) return;
          this.state = 'RECONNECTING';
          this.scheduleReconnect(normalizedSymbols, timeframe);
        };
      } catch (err) {
        this.error = err instanceof Error ? err.message : 'WebSocket initialization failed.';
        this.state = 'DISCONNECTED';
      }
    }

    this.heartbeatTimer = setInterval(() => {
      if (!this.running) return;
      if (this.lastMessageAt !== null && Date.now() - this.lastMessageAt > STALE_THRESHOLD_MS) {
        this.state = 'STALE';
      }
    }, 10_000);
  }

  private scheduleReconnect(symbols: readonly string[], timeframe: CandleTimeframe): void {
    if (!this.running || this.reconnectTimer) return;
    this.reconnectCount += 1;
    const delay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(4, this.reconnectCount - 1));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running) {
        this.start(symbols, timeframe, this.onClosedCandle);
      }
    }, delay);
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const ws of this.sockets) {
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.sockets = [];
    this.subscribedStreams = 0;
    this.subscribedSymbols = [];
    this.subscribedSymbolSet.clear();
    this.state = 'DISCONNECTED';
  }
}

const globalForWsEngine = globalThis as typeof globalThis & {
  __smartexitBinanceWsKlineEngine?: BinanceWsKlineEngine;
};
export const binanceWsKlineEngine =
  globalForWsEngine.__smartexitBinanceWsKlineEngine ??= new BinanceWsKlineEngine();
