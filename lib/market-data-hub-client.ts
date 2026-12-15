import { binanceRateLimiter } from './binance-rate-limit';
import {
  detectCandleGaps,
  sharedCandleCache,
  timeframeToMs,
  type CachedCandle,
  type CandleTimeframe,
} from './candle-cache';
import {
  isProviderCompatibleSymbol,
  resolveAlternativeInstrument,
  type AlternativeMarketProvider,
} from './market-data/alternative-instruments';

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
const providerLatencyByFetch = new WeakMap<typeof fetch, Map<AlternativeMarketProvider, number>>();
const providerCooldownUntilByFetch = new WeakMap<typeof fetch, Map<AlternativeMarketProvider, number>>();
const PROVIDER_COOLDOWN_MS = 60_000;
export type MarketDataProviderDiagnostic = {
  provider: string;
  outcome: 'unsupported' | 'timeout' | 'http_error' | 'invalid_response' | 'invalid_candles';
  statusCode?: number;
};

interface RawCandle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizeHubSymbolIdentity(symbol: string): string {
  const trimmed = symbol.trim().toUpperCase();
  if (!trimmed) return '';
  if (trimmed.endsWith('USD_PERP')) {
    return trimmed.replace(/[^A-Z0-9_]/g, '');
  }
  return trimmed
    .replace(/[-_.]?SWAP$/i, '')
    .replace(/[-_.]?PERP$/i, '')
    .replace(/:USDT$/i, '')
    .replace(/[^A-Z0-9]/g, '');
}

function providerCacheKey(provider: string): string {
  const normalized = provider.trim().toUpperCase();
  if (normalized.includes('BINANCE')) return 'BINANCE';
  if (normalized.includes('BYBIT')) return 'BYBIT_PUBLIC';
  if (normalized.includes('OKX')) return 'OKX_PUBLIC';
  if (normalized.includes('GATE')) return 'GATEIO_PUBLIC';
  if (normalized.includes('COINAPI')) return 'COINAPI';
  return `HUB_${normalized.replace(/[^A-Z0-9]+/g, '_').slice(0, 40) || 'UNKNOWN'}`;
}

function classifyProviderError(error: unknown): MarketDataProviderDiagnostic['outcome'] {
  if (error instanceof Error && error.message === 'timeout') return 'timeout';
  if (error instanceof Error && /^http_\d{3}$/.test(error.message)) return 'http_error';
  return 'invalid_response';
}

function normalizeCandleSeries(
  raw: readonly RawCandle[],
  timeframe: CandleTimeframe,
  requestedLimit: number,
  now: number,
  priceMultiplier = 1,
): CachedCandle[] | null {
  const intervalMs = timeframeToMs(timeframe);
  const minimumCount = Math.min(210, requestedLimit);
  if (raw.length < minimumCount || !Number.isFinite(priceMultiplier) || priceMultiplier <= 0) return null;

  const seenOpenTimes = new Set<number>();
  const normalized: CachedCandle[] = [];
  for (const candle of raw) {
    if (
      ![
        candle.openTime,
        candle.open,
        candle.high,
        candle.low,
        candle.close,
        candle.volume,
      ].every(Number.isFinite) ||
      candle.openTime < 0 ||
      candle.open <= 0 ||
      candle.high <= 0 ||
      candle.low <= 0 ||
      candle.close <= 0 ||
      candle.volume < 0 ||
      candle.high < Math.max(candle.open, candle.close) ||
      candle.low > Math.min(candle.open, candle.close) ||
      candle.high < candle.low ||
      Math.abs(candle.openTime % intervalMs) > 1_000 ||
      seenOpenTimes.has(candle.openTime)
    ) {
      return null;
    }
    seenOpenTimes.add(candle.openTime);
    const closeTime = candle.openTime + intervalMs - 1;
    if (closeTime >= now) continue;
    const close = candle.close * priceMultiplier;
    const quoteVolume = Number.isFinite(candle.quoteVolume) && candle.quoteVolume! >= 0
      ? candle.quoteVolume!
      : null;
    const volume = quoteVolume === null
      ? candle.volume / priceMultiplier
      : quoteVolume / close;
    if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(volume) || volume < 0) return null;
    normalized.push({
      openTime: candle.openTime,
      closeTime,
      high: candle.high * priceMultiplier,
      low: candle.low * priceMultiplier,
      close,
      volume,
    });
  }

  normalized.sort((left, right) => left.openTime - right.openTime);
  if (normalized.length < minimumCount) return null;
  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index]!.openTime <= normalized[index - 1]!.openTime) return null;
  }
  if (detectCandleGaps(normalized, intervalMs)) return null;

  const latest = normalized.at(-1)!;
  const maximumAgeMs = Math.max(
    intervalMs + 60_000,
    Math.min(30 * 60_000, intervalMs * 3 + 120_000),
  );
  if (now - latest.closeTime > maximumAgeMs) return null;
  return normalized.slice(-requestedLimit);
}

async function withRequestTimeout<T>(
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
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
    onProviderDiagnostic?: (diagnostic: MarketDataProviderDiagnostic) => void;
  } = {},
): Promise<HubCandlesResult> {
  const cbStatus = binanceRateLimiter.getStatus();
  const cachedProviders = cbStatus.state === 'OPEN'
    ? ['BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC', 'COINAPI']
    : ['BINANCE', 'BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC', 'COINAPI'];
  if (!options.forceRefresh) {
    for (const provider of cachedProviders) {
      const cached = sharedCandleCache.assess(provider, symbol, timeframe);
      if (
        cached.candles.length >= Math.min(limit, 50) &&
        (cached.status === 'FRESH_LIVE' || cached.status === 'VALID_CACHED')
      ) {
        return {
          candles: cached.candles.slice(-limit),
          provider,
          source: 'LOCAL_CACHE',
          crossValidated: false,
        };
      }
    }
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
    for (const [endpointIndex, endpoint] of endpoints.entries()) {
      const remainingBudgetMs = totalDeadline === null ? null : totalDeadline - Date.now();
      if (remainingBudgetMs !== null && remainingBudgetMs <= 0) break;
      const requestTimeoutMs = remainingBudgetMs === null
        ? endpointTimeoutMs
        : Math.min(endpointTimeoutMs, Math.max(1, Math.ceil(remainingBudgetMs / (endpoints.length - endpointIndex))));
      try {
        const canonicalSymbol = normalizeHubSymbolIdentity(symbol);
        const hubLimit = Math.min(300, Math.max(1, Math.floor(limit)) + 1);
        const target = `${endpoint.url}/api/v1/market-data/candles?symbol=${encodeURIComponent(canonicalSymbol || symbol)}&timeframe=${encodeURIComponent(timeframe)}&limit=${hubLimit}&crossValidate=true`;
        let httpFailed = false;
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
          if (!res.ok) {
            httpFailed = true;
            options.onProviderDiagnostic?.({
              provider: endpoint.source,
              outcome: 'http_error',
              statusCode: res.status,
            });
            return null;
          }
          return await res.json() as HubCandleResponse;
        });
        if (httpFailed) {
          continue;
        }
        if (
          !body?.ok ||
          !Array.isArray(body.candles) ||
          body.candles.length === 0 ||
          typeof body.provider !== 'string' ||
          !body.provider.trim()
        ) {
          options.onProviderDiagnostic?.({ provider: endpoint.source, outcome: 'invalid_response' });
          continue;
        }

        const candleProvider = providerCacheKey(body.provider);

        const now = Date.now();
        const intervalMs = timeframeToMs(timeframe);
        if (body.candles.some((candle) =>
          typeof candle.symbol !== 'string' ||
          normalizeHubSymbolIdentity(candle.symbol) !== normalizeHubSymbolIdentity(symbol) ||
          candle.timeframe !== timeframe ||
          providerCacheKey(candle.provider) !== candleProvider ||
          typeof candle.isClosed !== 'boolean' ||
          !Number.isFinite(candle.openTime) ||
          candle.closeTime !== candle.openTime + intervalMs - 1 ||
          !Number.isFinite(candle.sourceTimestamp) ||
          candle.sourceTimestamp > now + 10_000 ||
          now - candle.sourceTimestamp > Math.max(intervalMs * 3, 30 * 60_000)
        )) {
          options.onProviderDiagnostic?.({ provider: endpoint.source, outcome: 'invalid_response' });
          continue;
        }
        const closedCandles = body.candles.filter((candle) => candle.isClosed === true);
        const raw: RawCandle[] = closedCandles.map((candle) => ({
          openTime: candle.openTime,
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
          volume: candle.volume,
          quoteVolume: null,
        }));
        const normalized = normalizeCandleSeries(raw, timeframe, limit, now);
        if (!normalized) {
          options.onProviderDiagnostic?.({ provider: endpoint.source, outcome: 'invalid_candles' });
          continue;
        }
        sharedCandleCache.setHistory(candleProvider, symbol, timeframe, normalized);
        return {
          candles: normalized,
          provider: body.provider,
          source: endpoint.source,
          crossValidated: Boolean(body.crossValidated),
        };
      } catch (error) {
        options.onProviderDiagnostic?.({
          provider: endpoint.source,
          outcome: classifyProviderError(error),
        });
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
  onProviderDiagnostic?: (diagnostic: MarketDataProviderDiagnostic) => void,
): Promise<{
  candles: CachedCandle[];
  provider: 'BYBIT_PUBLIC' | 'OKX_PUBLIC' | 'GATEIO_PUBLIC';
  sourceTimestamp: number;
} | null> {
  const canonical = symbol.trim().toUpperCase();
  const boundedLimit = Math.max(1, Math.min(300, Math.floor(limit)));
  const totalDeadline = Date.now() + Math.max(1, Number.isFinite(timeoutMs) ? timeoutMs : 8000);
  const requestedLimit = Math.min(1_000, boundedLimit + 1);
  const bybitIntervalMap: Record<CandleTimeframe, string> = {
    '1m': '1', '3m': '3', '5m': '5', '15m': '15', '1h': '60', '4h': '240',
  };
  const okxBarMap: Record<CandleTimeframe, string> = {
    '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H',
  };
  const providers: AlternativeMarketProvider[] = timeframe === '3m'
    ? ['BYBIT_PUBLIC', 'OKX_PUBLIC']
    : ['BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC'];
  let latencyByProvider = providerLatencyByFetch.get(fetchImpl);
  if (!latencyByProvider) {
    latencyByProvider = new Map<AlternativeMarketProvider, number>([
      ['BYBIT_PUBLIC', 1_200],
      ['OKX_PUBLIC', 1_500],
      ['GATEIO_PUBLIC', 1_800],
    ]);
    providerLatencyByFetch.set(fetchImpl, latencyByProvider);
  }
  let cooldownByProvider = providerCooldownUntilByFetch.get(fetchImpl);
  if (!cooldownByProvider) {
    cooldownByProvider = new Map<AlternativeMarketProvider, number>();
    providerCooldownUntilByFetch.set(fetchImpl, cooldownByProvider);
  }
  const reportFailure = (
    provider: AlternativeMarketProvider,
    error: unknown,
  ) => {
    const outcome = classifyProviderError(error);
    const statusCode = error instanceof Error && /^http_\d{3}$/.test(error.message)
      ? Number(error.message.slice(5))
      : undefined;
    if (statusCode === 403 || statusCode === 451 || statusCode === 429) {
      cooldownByProvider!.set(provider, Date.now() + PROVIDER_COOLDOWN_MS);
    }
    onProviderDiagnostic?.({
      provider,
      outcome: statusCode === 404 || statusCode === 400 ? 'unsupported' : outcome,
      ...(statusCode ? { statusCode } : {}),
    });
  };
  const requestBudgetFor = (provider: AlternativeMarketProvider, remainingMs: number, providersRemaining: number) => {
    const fairShareMs = Math.ceil(remainingMs / providersRemaining);
    const adaptiveCeilingMs = Math.max(1_000, Math.min(5_000, Math.ceil((latencyByProvider.get(provider) ?? 1_500) * 2.5)));
    return Math.max(1, Math.min(fairShareMs, adaptiveCeilingMs, remainingMs));
  };
  const requestJsonWithStatus = async (url: string, timeout: number): Promise<unknown> =>
    withRequestTimeout(timeout, async (signal) => {
      const response = await fetchImpl(url, { signal, cache: 'no-store' });
      if (!response.ok) throw new Error(`http_${response.status}`);
      return response.json();
    });

  for (const [providerIndex, provider] of providers.entries()) {
    if (!isProviderCompatibleSymbol(provider, canonical)) {
      onProviderDiagnostic?.({ provider, outcome: 'unsupported' });
      continue;
    }
    const blockedUntil = cooldownByProvider.get(provider) ?? 0;
    if (blockedUntil > Date.now()) {
      onProviderDiagnostic?.({ provider, outcome: 'http_error', statusCode: 403 });
      continue;
    }
    const remainingMs = totalDeadline - Date.now();
    if (remainingMs <= 0) {
      onProviderDiagnostic?.({ provider, outcome: 'timeout' });
      break;
    }
    const providerBudgetMs = Math.ceil(remainingMs / (providers.length - providerIndex));
    const discoveryStartedAt = Date.now();
    let instrument: Awaited<ReturnType<typeof resolveAlternativeInstrument>>;
    try {
      onProviderAttempt?.(provider);
      instrument = await resolveAlternativeInstrument(
        provider,
        canonical,
        fetchImpl,
        requestBudgetFor(provider, providerBudgetMs, providers.length - providerIndex),
      );
    } catch (error) {
      latencyByProvider.set(provider, Date.now() - discoveryStartedAt);
      reportFailure(provider, error);
      continue;
    }
    latencyByProvider.set(
      provider,
      Math.max(100, Math.round((latencyByProvider.get(provider)! * 0.6) + ((Date.now() - discoveryStartedAt) * 0.4))),
    );
    if (!instrument) {
      onProviderDiagnostic?.({ provider, outcome: 'unsupported' });
      continue;
    }

    const candleBudgetMs = totalDeadline - Date.now();
    if (candleBudgetMs <= 0) {
      onProviderDiagnostic?.({ provider, outcome: 'timeout' });
      break;
    }
    const requestTimeoutMs = requestBudgetFor(
      provider,
      candleBudgetMs,
      providers.length - providerIndex,
    );
    const candleStartedAt = Date.now();
    try {
      onProviderAttempt?.(provider);
      let raw: RawCandle[] = [];
      if (provider === 'BYBIT_PUBLIC') {
        const url = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(instrument.providerSymbol)}&interval=${bybitIntervalMap[timeframe]}&limit=${requestedLimit}`;
        const body = asRecord(await requestJsonWithStatus(url, requestTimeoutMs));
        const result = asRecord(body?.result);
        const list = result?.list;
        if (body?.retCode !== 0 || !Array.isArray(list)) throw new Error('invalid_response');
        raw = list.flatMap((row): RawCandle[] => {
          if (!Array.isArray(row) || row.length < 6) return [];
          const openTime = Number(row[0]);
          const open = Number(row[1]);
          const high = Number(row[2]);
          const low = Number(row[3]);
          const close = Number(row[4]);
          const volume = Number(row[5]);
          const quoteVolume = Number.isFinite(Number(row[6])) ? Number(row[6]) : null;
          return [{ openTime, open, high, low, close, volume, quoteVolume }];
        });
      } else if (provider === 'OKX_PUBLIC') {
        const url = `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instrument.providerSymbol)}&bar=${okxBarMap[timeframe]}&limit=${requestedLimit}`;
        const body = asRecord(await requestJsonWithStatus(url, requestTimeoutMs));
        if (body?.code !== '0' || !Array.isArray(body.data)) throw new Error('invalid_response');
        raw = body.data.flatMap((value: unknown): RawCandle[] => {
          const row = value as unknown[];
          if (!Array.isArray(row) || row.length < 6) return [];
          const openTime = Number(row[0]);
          const open = Number(row[1]);
          const high = Number(row[2]);
          const low = Number(row[3]);
          const close = Number(row[4]);
          const volume = row[6] !== undefined && row[6] !== null
            ? Number(row[6])
            : Number(row[5]) * (instrument.contractMultiplier ?? 1);
          const quoteVolume = Number.isFinite(Number(row[7])) ? Number(row[7]) : null;
          return [{
            openTime,
            open,
            high,
            low,
            close,
            volume,
            quoteVolume,
          }];
        });
      } else {
        const gateInterval: Record<CandleTimeframe, string> = {
          '1m': '1m', '3m': '10s', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h',
        };
        const url = `https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${encodeURIComponent(instrument.providerSymbol)}&interval=${gateInterval[timeframe]}&limit=${requestedLimit}`;
        const body = await requestJsonWithStatus(url, requestTimeoutMs);
        if (!Array.isArray(body)) throw new Error('invalid_response');
        raw = body.flatMap((value): RawCandle[] => {
          const row = asRecord(value);
          if (!row) return [];
          const openTime = Number(row.t) * 1000;
          const open = Number(row.o);
          const high = Number(row.h);
          const low = Number(row.l);
          const close = Number(row.c);
          const volume = Number(row.v) * (instrument.contractMultiplier ?? 1);
          const quoteVolume = Number.isFinite(Number(row.sum)) ? Number(row.sum) : null;
          return [{ openTime, open, high, low, close, volume, quoteVolume }];
        });
      }

      const now = Date.now();
      const normalized = normalizeCandleSeries(
        raw,
        timeframe,
        boundedLimit,
        now,
        instrument.priceMultiplier,
      );
      if (!normalized) {
        onProviderDiagnostic?.({ provider, outcome: 'invalid_candles' });
        continue;
      }
      latencyByProvider.set(
        provider,
        Math.max(100, Math.round((latencyByProvider.get(provider)! * 0.6) + ((Date.now() - candleStartedAt) * 0.4))),
      );
      sharedCandleCache.setHistory(provider, canonical, timeframe, normalized, now);
      return { candles: normalized, provider, sourceTimestamp: now };
    } catch (error) {
      latencyByProvider.set(provider, Date.now() - candleStartedAt);
      reportFailure(provider, error);
    }
  }

  return null;
}
