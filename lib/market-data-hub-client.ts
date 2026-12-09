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

export function resolveMarketDataHubConfig(env: NodeJS.ProcessEnv = process.env): MarketDataHubClientConfig | null {
  const primary = env.SMARTEXIT_MARKET_DATA_HUB_URL?.trim() || env.SMARTEXIT_AI_HUB_URL?.trim() || '';
  const apiKey = env.SMARTEXIT_MARKET_DATA_HUB_API_KEY?.trim() || env.SMARTEXIT_AI_HUB_API_KEY?.trim() || '';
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
): Promise<{
  candles: CachedCandle[];
  provider: string;
  source: 'HUB_PRIMARY' | 'HUB_BACKUP' | 'LOCAL_CACHE';
  crossValidated: boolean;
} | null> {
  const cached = sharedCandleCache.assess('BINANCE', symbol, timeframe);
  if (cached.candles.length >= Math.min(limit, 50) && (cached.status === 'FRESH_LIVE' || cached.status === 'VALID_CACHED')) {
    return {
      candles: cached.candles.slice(-limit),
      provider: 'CACHE',
      source: 'LOCAL_CACHE',
      crossValidated: false,
    };
  }

  if (!config) return null;
  const fetchFn = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 8000;
  const endpoints: Array<{ url: string; source: 'HUB_PRIMARY' | 'HUB_BACKUP' }> = [
    { url: config.primaryBaseUrl, source: 'HUB_PRIMARY' },
    ...(config.backupBaseUrl ? [{ url: config.backupBaseUrl, source: 'HUB_BACKUP' as const }] : []),
  ];

  const cbStatus = binanceRateLimiter.getStatus();

  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const target = `${endpoint.url}/api/v1/market-data/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&limit=${limit}&crossValidate=true`;
      const res = await fetchFn(target, {
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!res.ok) continue;
      const body = (await res.json()) as HubCandleResponse;
      if (!body.ok || !Array.isArray(body.candles) || body.candles.length === 0) continue;

      // Never treat alternative exchange data as Binance execution readiness during active Binance cooldown
      if (cbStatus.state === 'OPEN' && body.provider === 'BINANCE_FUTURES') {
        continue;
      }

      const normalized: CachedCandle[] = body.candles.map((c) => ({
        openTime: c.openTime,
        closeTime: c.closeTime,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));
      sharedCandleCache.setHistory('BINANCE', symbol, timeframe, normalized);
      return {
        candles: normalized,
        provider: body.provider,
        source: endpoint.source,
        crossValidated: Boolean(body.crossValidated),
      };
    } catch {
      // Try backup gateway
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
