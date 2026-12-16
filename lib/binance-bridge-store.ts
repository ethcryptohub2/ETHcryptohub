import type { CachedCandle, CandleTimeframe } from './candle-cache';

export const BRIDGE_HEARTBEAT_KEY = 'binance_bridge_heartbeat';
export const BRIDGE_SNAPSHOT_KEY = 'binance_bridge_market_snapshot';
export const BRIDGE_HEARTBEAT_TTL_MS = 180_000;

export interface BridgeHeartbeatRecord {
  workerId: string;
  runId: string;
  region: string;
  heartbeatAt: string;
  expiresAt: string;
  wsConnected: boolean;
  eligibleCount: number;
  lastError: string | null;
}

export interface BridgeTickerRecord {
  symbol: string;
  lastPrice: number;
  quoteVolume24h: number;
  priceChangePercent24h: number;
  sourceTimestamp: number;
}

export interface BridgeMarketSnapshot {
  runId: string;
  provider: 'BINANCE_FUTURES';
  source: 'BINANCE_USDM_BRIDGE';
  updatedAt: string;
  sourceTimestamp: number;
  timeframe: CandleTimeframe;
  eligibleCount: number;
  tickers: Record<string, BridgeTickerRecord>;
  candlesBySymbol: Record<string, CachedCandle[]>;
}

export function isBridgeHeartbeatFresh(heartbeat: BridgeHeartbeatRecord | null | undefined, now = Date.now()): boolean {
  if (!heartbeat) return false;
  const hbMs = Date.parse(heartbeat.heartbeatAt);
  const expMs = Date.parse(heartbeat.expiresAt);
  if (!Number.isFinite(hbMs) || !Number.isFinite(expMs)) return false;
  return now <= expMs && now - hbMs <= BRIDGE_HEARTBEAT_TTL_MS && hbMs <= now + 10_000;
}

export type BridgeQueryFn = <T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[]; rowCount?: number | null }>;

export async function saveBinanceBridgeIngest(params: {
  workerId: string;
  runId: string;
  region: string;
  timeframe: CandleTimeframe;
  heartbeatAt: string;
  wsConnected: boolean;
  eligibleCount: number;
  lastError?: string | null;
  tickers?: BridgeTickerRecord[];
  candles?: Array<CachedCandle & { symbol: string }>;
  now?: number;
  queryFn?: BridgeQueryFn;
}): Promise<{ acceptedCandles: number; acceptedTickers: number; expiresAt: string }> {
  const now = params.now ?? Date.now();
  const expiresAt = new Date(now + BRIDGE_HEARTBEAT_TTL_MS).toISOString();
  let query: BridgeQueryFn;
  if (params.queryFn) {
    query = params.queryFn;
  } else {
    const db = await import('./db');
    query = (db.authQuery ?? db.query) as BridgeQueryFn;
  }

  const heartbeat: BridgeHeartbeatRecord = {
    workerId: params.workerId,
    runId: params.runId,
    region: params.region,
    heartbeatAt: params.heartbeatAt,
    expiresAt,
    wsConnected: params.wsConnected,
    eligibleCount: params.eligibleCount,
    lastError: params.lastError ?? null,
  };

  await query(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [BRIDGE_HEARTBEAT_KEY, JSON.stringify(heartbeat)],
  );

  const existingRes = await query<{ value_json: BridgeMarketSnapshot }>(
    `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
    [BRIDGE_SNAPSHOT_KEY],
  );
  const prev = existingRes.rows[0]?.value_json;
  const tickers: Record<string, BridgeTickerRecord> = { ...(prev?.tickers ?? {}) };
  const candlesBySymbol: Record<string, CachedCandle[]> = { ...(prev?.candlesBySymbol ?? {}) };

  let acceptedTickers = 0;
  for (const t of params.tickers ?? []) {
    const sym = t.symbol.trim().toUpperCase();
    if (!sym || !Number.isFinite(t.lastPrice) || t.lastPrice <= 0) continue;
    tickers[sym] = { ...t, symbol: sym };
    acceptedTickers += 1;
  }

  let acceptedCandles = 0;
  for (const c of params.candles ?? []) {
    const sym = c.symbol.trim().toUpperCase();
    if (!sym || !Number.isFinite(c.close) || c.close <= 0 || c.high < c.low || c.closeTime <= c.openTime) continue;
    const key = `${sym}:${params.timeframe}`;
    const existing = candlesBySymbol[key] ?? [];
    const candle: CachedCandle = {
      openTime: c.openTime,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      closeTime: c.closeTime,
    };
    const idx = existing.findIndex((item) => item.openTime === candle.openTime);
    if (idx >= 0) {
      existing[idx] = candle;
    } else {
      existing.push(candle);
      existing.sort((a, b) => a.openTime - b.openTime);
      if (existing.length > 250) {
        existing.splice(0, existing.length - 250);
      }
    }
    candlesBySymbol[key] = existing;
    acceptedCandles += 1;
  }

  const snapshot: BridgeMarketSnapshot = {
    runId: params.runId,
    provider: 'BINANCE_FUTURES',
    source: 'BINANCE_USDM_BRIDGE',
    updatedAt: new Date(now).toISOString(),
    sourceTimestamp: now,
    timeframe: params.timeframe,
    eligibleCount: params.eligibleCount,
    tickers,
    candlesBySymbol,
  };

  await query(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [BRIDGE_SNAPSHOT_KEY, JSON.stringify(snapshot)],
  );

  return { acceptedCandles, acceptedTickers, expiresAt };
}

export async function readBinanceBridgeStatus(
  now = Date.now(),
  queryFn?: BridgeQueryFn,
): Promise<{
  fresh: boolean;
  heartbeat: BridgeHeartbeatRecord | null;
  snapshotUpdatedAt: string | null;
  candleSeriesCount: number;
  tickerCount: number;
}> {
  try {
    let query: BridgeQueryFn;
    if (queryFn) {
      query = queryFn;
    } else {
      const db = await import('./db');
      query = (db.authQuery ?? db.query) as BridgeQueryFn;
    }
    const res = await query<{ key: string; value_json: unknown }>(
      `SELECT key, value_json FROM public.app_settings WHERE key IN ($1, $2)`,
      [BRIDGE_HEARTBEAT_KEY, BRIDGE_SNAPSHOT_KEY],
    );
    const byKey = new Map(res.rows.map((r) => [r.key, r.value_json]));
    const heartbeat = (byKey.get(BRIDGE_HEARTBEAT_KEY) as BridgeHeartbeatRecord | undefined) ?? null;
    const snapshot = (byKey.get(BRIDGE_SNAPSHOT_KEY) as BridgeMarketSnapshot | undefined) ?? null;
    return {
      fresh: isBridgeHeartbeatFresh(heartbeat, now),
      heartbeat,
      snapshotUpdatedAt: snapshot?.updatedAt ?? null,
      candleSeriesCount: snapshot ? Object.keys(snapshot.candlesBySymbol ?? {}).length : 0,
      tickerCount: snapshot ? Object.keys(snapshot.tickers ?? {}).length : 0,
    };
  } catch {
    return {
      fresh: false,
      heartbeat: null,
      snapshotUpdatedAt: null,
      candleSeriesCount: 0,
      tickerCount: 0,
    };
  }
}

export async function readFreshBridgeCandles(
  symbol: string,
  timeframe: CandleTimeframe,
  limit = 210,
  now = Date.now(),
  maxAgeMs = 30 * 60_000,
  queryFn?: BridgeQueryFn,
): Promise<{ candles: CachedCandle[]; ticker: BridgeTickerRecord | null; runId: string } | null> {
  try {
    let query: BridgeQueryFn;
    if (queryFn) {
      query = queryFn;
    } else {
      const db = await import('./db');
      query = (db.authQuery ?? db.query) as BridgeQueryFn;
    }
    const res = await query<{ key: string; value_json: unknown }>(
      `SELECT key, value_json FROM public.app_settings WHERE key IN ($1, $2)`,
      [BRIDGE_HEARTBEAT_KEY, BRIDGE_SNAPSHOT_KEY],
    );
    const byKey = new Map(res.rows.map((r) => [r.key, r.value_json]));
    const heartbeat = (byKey.get(BRIDGE_HEARTBEAT_KEY) as BridgeHeartbeatRecord | undefined) ?? null;
    if (!isBridgeHeartbeatFresh(heartbeat, now)) return null;

    const snapshot = (byKey.get(BRIDGE_SNAPSHOT_KEY) as BridgeMarketSnapshot | undefined) ?? null;
    if (!snapshot) return null;

    const sym = symbol.trim().toUpperCase();
    const series = snapshot.candlesBySymbol?.[`${sym}:${timeframe}`] ?? [];
    if (series.length < Math.min(210, limit)) return null;

    const latest = series.at(-1);
    if (!latest || latest.closeTime >= now || now - latest.closeTime > maxAgeMs) {
      return null;
    }
    return {
      candles: series.slice(-limit),
      ticker: snapshot.tickers?.[sym] ?? null,
      runId: snapshot.runId,
    };
  } catch {
    return null;
  }
}
