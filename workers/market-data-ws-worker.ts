import os from 'node:os';
import { binanceRateLimiter } from '../lib/binance-rate-limit';
import { binanceWsKlineEngine } from '../lib/ws-kline-engine';
import { AlternativeWsKlineEngine } from '../lib/ws-alt-kline-engine';
import { resolveMarketDataHubConfig } from '../lib/market-data-hub-client';
import type { CachedCandle, CandleTimeframe } from '../lib/candle-cache';

const HEARTBEAT_INTERVAL_MS = 15_000;

export class PersistentMarketDataWorker {
  private readonly workerId: string;
  private readonly platform: 'render' | 'northflank' | 'other';
  private readonly region: string;
  private readonly altWsEngine = new AlternativeWsKlineEngine();
  private fencingToken = 0;
  private isLeader = false;
  private pendingCandles: Array<{
    symbol: string;
    timeframe: CandleTimeframe;
    provider: 'BINANCE_FUTURES' | 'BYBIT' | 'OKX';
    openTime: number;
    closeTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    isClosed: boolean;
    sourceTimestamp: number;
  }> = [];

  constructor() {
    this.platform = process.env.RENDER_SERVICE_ID
      ? 'render'
      : process.env.NF_JOB_ID || process.env.NORTHFLANK_APP_ID
        ? 'northflank'
        : 'other';
    this.workerId = process.env.MARKET_DATA_WORKER_ID?.trim()
      || `${this.platform}:${os.hostname()}:${process.pid}`;
    this.region = process.env.RENDER_REGION?.trim() || process.env.AWS_REGION?.trim() || 'ap-southeast';
  }

  onClosedCandle(
    symbol: string,
    timeframe: CandleTimeframe,
    candle: CachedCandle,
    provider: 'BINANCE_FUTURES' | 'BYBIT' | 'OKX' = 'BINANCE_FUTURES',
  ): void {
    if (!this.isLeader) return;
    this.pendingCandles.push({
      symbol,
      timeframe,
      provider,
      openTime: candle.openTime,
      closeTime: candle.closeTime,
      open: candle.close,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      isClosed: true,
      sourceTimestamp: Date.now(),
    });
    if (this.pendingCandles.length > 500) {
      this.pendingCandles.splice(0, this.pendingCandles.length - 500);
    }
  }

  async tick(fetchImpl: typeof fetch = fetch): Promise<boolean> {
    const config = resolveMarketDataHubConfig();
    if (!config) return false;

    const ws = binanceWsKlineEngine.getHealth();
    const altWs = this.altWsEngine.getHealth();
    const wsConnected = ws.state === 'CONNECTED' || altWs.state === 'CONNECTED';
    const activeConnections = ws.activeConnections + altWs.activeConnections;
    const subscribedStreams = ws.subscribedStreams + altWs.subscribedStreams;
    const batch = this.isLeader ? this.pendingCandles.splice(0, 200) : [];
    const payload = {
      workerId: this.workerId,
      platform: this.platform,
      region: this.region,
      fencingToken: this.fencingToken || undefined,
      wsConnected,
      activeConnections,
      subscribedStreams,
      coveredSymbols: subscribedStreams,
      lastCandleAt: ws.lastMessageAt ?? altWs.lastMessageAt,
      errorCount: ws.error || altWs.error ? 1 : 0,
      candles: batch,
    };

    const endpoints = [config.primaryBaseUrl, ...(config.backupBaseUrl ? [config.backupBaseUrl] : [])];
    for (const base of endpoints) {
      try {
        const res = await fetchImpl(`${base}/api/v1/market-data/ingest`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        if (res.status === 409) {
          this.isLeader = false;
          continue;
        }
        if (!res.ok) continue;
        const json = (await res.json()) as { ok?: boolean; lease?: { isLeader: boolean; fencingToken: number } };
        if (json.ok && json.lease) {
          this.isLeader = json.lease.isLeader;
          if (json.lease.fencingToken > 0) this.fencingToken = json.lease.fencingToken;
          return true;
        }
      } catch {
        // Try backup endpoint
      }
    }
    return false;
  }

  start(symbols: readonly string[], timeframe: CandleTimeframe = '15m'): ReturnType<typeof setInterval> {
    const cb = binanceRateLimiter.getStatus();
    if (cb.state === 'OPEN') {
      this.altWsEngine.start(symbols, timeframe, 'BYBIT', (sym, tf, candle, isClosed, provider) => {
        if (isClosed) this.onClosedCandle(sym, tf, candle, provider);
      });
    } else {
      binanceWsKlineEngine.start(symbols, timeframe, (sym, tf, candle) => {
        this.onClosedCandle(sym, tf, candle, 'BINANCE_FUTURES');
      });
    }
    void this.tick();
    return setInterval(() => {
      void this.tick();
    }, HEARTBEAT_INTERVAL_MS);
  }
}
