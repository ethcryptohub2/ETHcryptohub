import { binanceRateLimiter } from './binance-rate-limit';
import { sharedCandleCache, type CachedCandle, type CandleTimeframe } from './candle-cache';

export interface HubCandleResponse {
  ok: boolean;
  candles: Array<{
    symbol: string;
    timeframe: string;
    provider: string;
    openTime: number;
    closeTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    isClosed: boolean;
    sourceTimestamp: number;
  }>;
  provider: string;
  fromCache: boolean;
  crossValidated: boolean;
  deviationPct: number | null;
}

export interface MarketDataHubClientConfig {
  primaryBaseUrl: string;
  backupBaseUrl?: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type HubCandlesResult = {
  candles: CachedCandle[];
  provider: string;
  source: 'HUB_PRIMARY' | 'HUB_BACKUP' | 'LOCAL_CACHE';
  crossValidated: boolean;
} | null;

const inFlightHubCandleRequests = new Map<string, Promise<HubCandlesResult>>();

async function withRequestTimeout<T>(
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Market-data request timed out.'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => request(controller.signal)),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function resolveMarketDataHubConfig(env: NodeJS.ProcessEnv = process.env): MarketDataHubClientConfig | null {
  const primary =
    env.SMARTEXIT_MARKET_DATA_HUB_URL?.trim() ||
    env.SMARTEXIT_AI_HUB_URL?.trim() ||
    env.AI_GATEWAY_URL?.trim() ||
    '';
  const apiKey =
    env.SMARTEXIT_MARKET_DATA_HUB_API_KEY?.trim() ||
    env.SMARTEXIT_AI_HUB_API_KEY?.trim() ||
    env.AI_GATEWAY_API_KEY?.trim() ||
    '';
  if (!primary || !apiKey) return null;
  return {
    primaryBaseUrl: primary.replace(/\/+$/, ''),
    backupBaseUrl: env.SMARTEXIT_MARKET_DATA_BACKUP_URL?.trim()?.replace(/\/+$/, '') || undefined,
    apiKey,
  };
}

/**
 * Fetches normalized candles from the independent Market Data Hub (with direct
 * backup gateway failover if Vercel is unavailable) and populates sharedCandleCache
 * so Standard and High-Risk strategies reuse candles without duplicate fetches.
 * Never bypasses Binance 418/429 cooldowns; Binance execution still requires
 * fresh Binance-specific price, instrument, and risk verification.
 */
export async function fetchHubCandlesWithBackup(
  symbol: string,
  timeframe: CandleTimeframe,
  limit = 210,
  config: MarketDataHubClientConfig | null = resolveMarketDataHubConfig(),
  options: {
    forceRefresh?: boolean;
    timeoutMs?: number;
    onEndpointAttempt?: (source: 'HUB_PRIMARY' | 'HUB_BACKUP') => void;
  } = {},
): Promise<HubCandlesResult> {
  const cached = sharedCandleCache.assess('BINANCE', symbol, timeframe);
  if (!options.forceRefresh && cached.candles.length >= Math.min(limit, 50) && (cached.status === 'FRESH_LIVE' || cached.status === 'VALID_CACHED')) {
    return {
      candles: cached.candles.slice(-limit),
      provider: 'CACHE',
      source: 'LOCAL_CACHE',
      crossValidated: false,
    };
  }

  if (!config) return null;
  const requestKey = `${symbol.toUpperCase()}|${timeframe}|${limit}|${config.primaryBaseUrl}|${config.backupBaseUrl ?? ''}|${options.timeoutMs ?? config.timeoutMs ?? 8000}`;
  const existing = inFlightHubCandleRequests.get(requestKey);
  if (existing) return existing;

  const request = (async (): Promise<HubCandlesResult> => {
    const fetchFn = config.fetchImpl ?? fetch;
    const configuredTimeoutMs = config.timeoutMs ?? 8000;
    const endpointTimeoutMs = Number.isFinite(configuredTimeoutMs)
      ? Math.max(1, configuredTimeoutMs)
      : 8000;
    const endpoints: Array<{ url: string; source: 'HUB_PRIMARY' | 'HUB_BACKUP' }> = [
      { url: config.primaryBaseUrl, source: 'HUB_PRIMARY' },
      ...(config.backupBaseUrl ? [{ url: config.backupBaseUrl, source: 'HUB_BACKUP' as const }] : []),
    ];
    const totalDeadline = options.timeoutMs === undefined
      ? null
      : Date.now() + Math.max(1, Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8000);
    const cbStatus = binanceRateLimiter.getStatus();

    for (const [endpointIndex, endpoint] of endpoints.entries()) {
      const remainingBudgetMs = totalDeadline === null ? null : totalDeadline - Date.now();
      if (remainingBudgetMs !== null && remainingBudgetMs <= 0) break;
      const requestTimeoutMs = remainingBudgetMs === null
        ? endpointTimeoutMs
        : Math.min(endpointTimeoutMs, Math.max(1, Math.ceil(remainingBudgetMs / (endpoints.length - endpointIndex))));
      try {
        const target = `${endpoint.url}/api/v1/market-data/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&limit=${limit}&crossValidate=true`;
        const body = await withRequestTimeout(requestTimeoutMs, async (signal) => {
          options.onEndpointAttempt?.(endpoint.source);
          const res = await fetchFn(target, {
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              Accept: 'application/json',
            },
            signal,
            cache: 'no-store',
          });
          return res.ok ? await res.json() as HubCandleResponse : null;
        });
        if (!body?.ok || !Array.isArray(body.candles) || body.candles.length === 0) continue;

        if (cbStatus.state === 'OPEN' && body.provider === 'BINANCE_FUTURES') {
          continue;
        }

        const now = Date.now();
        const normalized: CachedCandle[] = body.candles
          .filter((c) => c.closeTime < now)
          .map((c) => ({
          openTime: c.openTime,
          closeTime: c.closeTime,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
          }));
        if (normalized.length === 0) continue;
        sharedCandleCache.setHistory('BINANCE', symbol, timeframe, normalized);
        return {
          candles: normalized,
          provider: body.provider,
          source: endpoint.source,
          crossValidated: Boolean(body.crossValidated),
        };
      } catch {
        // Try backup gateway.
      }
    }

    return null;
  })();
  inFlightHubCandleRequests.set(requestKey, request);
  try {
    return await request;
  } finally {
    if (inFlightHubCandleRequests.get(requestKey) === request) {
      inFlightHubCandleRequests.delete(requestKey);
    }
  }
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

/**
 * Fetches public analysis/shadow-mode candles from Bybit Linear and OKX Swap
 * when Binance is in cooldown or the Market Data Hub is unconfigured/unreachable.
 * Strictly for market analysis/shadow mode; never used for Binance order execution.
 */
export async function fetchAlternativePublicCandles(
  symbol: string,
  timeframe: CandleTimeframe,
  limit = 210,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 8000,
  onProviderAttempt?: (provider: 'BYBIT_PUBLIC' | 'OKX_PUBLIC' | 'GATEIO_PUBLIC') => void,
): Promise<{
  candles: CachedCandle[];
  provider: 'BYBIT_PUBLIC' | 'OKX_PUBLIC' | 'GATEIO_PUBLIC';
  sourceTimestamp: number;
} | null> {
  const canonical = symbol.trim().toUpperCase();
  const boundedLimit = Math.max(1, Math.min(300, Math.floor(limit)));
  const intervalMs = tfMs(timeframe);
  const now = Date.now();
  const providerCount = timeframe === '3m' ? 2 : 3;
  const totalDeadline = Date.now() + Math.max(1, Number.isFinite(timeoutMs) ? timeoutMs : 8000);
  const cacheClosedCandles = (
    candles: CachedCandle[],
    provider: 'BYBIT_PUBLIC' | 'OKX_PUBLIC' | 'GATEIO_PUBLIC',
  ) => {
    const closedCandles = candles.filter((candle) => candle.closeTime < now);
    if (closedCandles.length === 0) return null;
    sharedCandleCache.setHistory('BINANCE', canonical, timeframe, closedCandles, now);
    return { candles: closedCandles, provider, sourceTimestamp: now };
  };

  // 1. Try Bybit Linear Perpetuals
  const bybitIntervalMap: Record<CandleTimeframe, string> = {
    '1m': '1', '3m': '3', '5m': '5', '15m': '15', '1h': '60', '4h': '240',
  };
  try {
    const remainingBudgetMs = totalDeadline - Date.now();
    if (remainingBudgetMs <= 0) return null;
    const requestTimeoutMs = Math.max(1, Math.ceil(remainingBudgetMs / providerCount));
    const url = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(canonical)}&interval=${bybitIntervalMap[timeframe]}&limit=${boundedLimit}`;
    const json = await withRequestTimeout(requestTimeoutMs, async (signal) => {
      onProviderAttempt?.('BYBIT_PUBLIC');
      const res = await fetchImpl(url, { signal, cache: 'no-store' });
      return res.ok ? await res.json() as { result?: { list?: unknown[] } } : null;
    });
    const list = json?.result?.list ?? [];
    const candles: CachedCandle[] = [];
    for (const row of list) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const openTime = Number(row[0]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const closeTime = openTime + intervalMs - 1;
      if (![openTime, high, low, close, volume, closeTime].every(Number.isFinite) || close <= 0 || high < low) continue;
      candles.push({ openTime, closeTime, high, low, close, volume });
    }
    candles.sort((a, b) => a.openTime - b.openTime);
    const cached = cacheClosedCandles(candles, 'BYBIT_PUBLIC');
    if (cached) return cached;
  } catch {
    // Fall through to OKX
  }

  // 2. Try OKX USDT-SWAP
  const base = canonical.endsWith('USDT') ? canonical.slice(0, -4) : canonical;
  const okxInst = `${base}-USDT-SWAP`;
  const okxBarMap: Record<CandleTimeframe, string> = {
    '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H',
  };
  try {
    const remainingBudgetMs = totalDeadline - Date.now();
    if (remainingBudgetMs <= 0) return null;
    const requestTimeoutMs = Math.max(1, Math.ceil(remainingBudgetMs / (providerCount - 1)));
    const url = `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(okxInst)}&bar=${okxBarMap[timeframe]}&limit=${boundedLimit}`;
    const json = await withRequestTimeout(requestTimeoutMs, async (signal) => {
      onProviderAttempt?.('OKX_PUBLIC');
      const res = await fetchImpl(url, { signal, cache: 'no-store' });
      return res.ok ? await res.json() as { data?: unknown[] } : null;
    });
    const list = json?.data ?? [];
    const candles: CachedCandle[] = [];
    for (const row of list) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const openTime = Number(row[0]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const closeTime = openTime + intervalMs - 1;
      if (![openTime, high, low, close, volume, closeTime].every(Number.isFinite) || close <= 0 || high < low) continue;
      candles.push({ openTime, closeTime, high, low, close, volume });
    }
    candles.sort((a, b) => a.openTime - b.openTime);
    const cached = cacheClosedCandles(candles, 'OKX_PUBLIC');
    if (cached) return cached;
  } catch {
    // Unavailable
  }

  // 3. Try Gate.io USDT Perpetuals for symbols unavailable on Bybit/OKX
  if (timeframe !== '3m') {
    const gateContract = `${base}_USDT`;
    try {
      const remainingBudgetMs = totalDeadline - Date.now();
      if (remainingBudgetMs <= 0) return null;
      const url = `https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${encodeURIComponent(gateContract)}&interval=${timeframe}&limit=${boundedLimit}`;
      const list = await withRequestTimeout(Math.max(1, remainingBudgetMs), async (signal) => {
        onProviderAttempt?.('GATEIO_PUBLIC');
        const res = await fetchImpl(url, { signal, cache: 'no-store' });
        return res.ok ? await res.json() as Array<{ t?: unknown; h?: unknown; l?: unknown; c?: unknown; v?: unknown }> : null;
      });
      const candles: CachedCandle[] = [];
      if (Array.isArray(list)) {
        for (const row of list) {
          const openTime = Number(row?.t) * 1000;
          const high = Number(row?.h);
          const low = Number(row?.l);
          const close = Number(row?.c);
          const volume = Number(row?.v ?? 0);
          const closeTime = openTime + intervalMs - 1;
          if (![openTime, high, low, close, volume, closeTime].every(Number.isFinite) || close <= 0 || high < low) continue;
          candles.push({ openTime, closeTime, high, low, close, volume });
        }
      }
      candles.sort((a, b) => a.openTime - b.openTime);
      const cached = cacheClosedCandles(candles, 'GATEIO_PUBLIC');
      if (cached) return cached;
    } catch {
      // Unavailable
    }
  }

  return null;
}
