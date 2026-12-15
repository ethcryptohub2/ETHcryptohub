import { z } from 'zod';
import { fetchBinanceRest } from '../../../../../lib/binance-rate-limit.js';
import { recordDiagnosticEvent } from '../../../../../lib/system-diagnostics';

const BINANCE_FUTURES_BASE_URL = 'https://fapi.binance.com';
const BYBIT_BASE_URL = 'https://api.bybit.com';
const CACHE_DURATION_MS = 60_000;
const CATALOG_CACHE_TTL_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

interface BinanceCatalogCacheEntry {
  contracts: BinanceContractMetadata[];
  fetchedAt: number;
  expiresAt: number;
}

const inFlightExchangeInfoByFetch = new WeakMap<typeof fetch, Promise<BinanceContractMetadata[]>>();
let liveCatalogCache: BinanceCatalogCacheEntry | null = null;

export function getBinanceCatalogCacheStatus(now = Date.now()): {
  cached: boolean;
  fetchedAt: string | null;
  ageMs: number | null;
  isStale: boolean;
  contractCount: number;
} {
  if (!liveCatalogCache) {
    return { cached: false, fetchedAt: null, ageMs: null, isStale: true, contractCount: 0 };
  }
  const ageMs = Math.max(0, now - liveCatalogCache.fetchedAt);
  return {
    cached: true,
    fetchedAt: new Date(liveCatalogCache.fetchedAt).toISOString(),
    ageMs,
    isStale: now >= liveCatalogCache.expiresAt,
    contractCount: liveCatalogCache.contracts.length,
  };
}

export function clearBinanceCatalogCache(): void {
  liveCatalogCache = null;
}

export class PublicMarketProviderError extends Error {
  constructor(
    readonly provider: 'BYBIT',
    readonly statusCode: number,
  ) {
    super(`${provider} public market request failed with HTTP ${statusCode}.`);
    this.name = 'PublicMarketProviderError';
  }
}

export async function fetchWithBackoff(
  request: typeof fetch,
  input: string | URL | Request,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const inputStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : typeof input === 'object' && input !== null && 'url' in input ? (input as Request).url : '';
  const isBinanceFapi = inputStr.includes('fapi.binance.com') && !inputStr.includes('demo-fapi.binance.com');
  const weight = inputStr.includes('/ticker/24hr') ? 40 : 1;

  if (isBinanceFapi) {
    return fetchBinanceRest(request, inputStr, { weight, timeoutMs });
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response;
    try {
      response = await request(input, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      lastError = error;
      if (attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
      continue;
    }
    if (response.ok) return response;
    lastError = new Error(`HTTP ${response.status}`);
    if (response.status === 418 || response.status === 429) {
      throw new PublicMarketProviderError('BYBIT', response.status);
    }
    if (response.status !== 408 && response.status < 500) break;
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Public exchange request failed.');
}

const exchangeInfoSchema = z.object({
  symbols: z.array(
    z.object({
      symbol: z.string().min(1),
      status: z.string(),
      contractType: z.string(),
      baseAsset: z.string().min(1),
      quoteAsset: z.string().min(1),
      onboardDate: z.number().int().nonnegative().optional(),
    }),
  ),
});

const tickerSchema = z.array(
  z.object({
    symbol: z.string().min(1),
    lastPrice: z.string().regex(/^\d+(?:\.\d+)?$/),
    priceChangePercent: z.string().regex(/^-?\d+(?:\.\d+)?$/),
    quoteVolume: z.string().regex(/^\d+(?:\.\d+)?$/),
    count: z.number().int().nonnegative(),
  }),
);

const bybitTickersSchema = z.object({
  retCode: z.literal(0),
  result: z.object({
    list: z.array(z.object({
      symbol: z.string().min(1),
      lastPrice: z.string(),
      price24hPcnt: z.string(),
      turnover24h: z.string(),
    })),
  }),
});

const bybitInstrumentsSchema = z.object({
  retCode: z.literal(0),
  result: z.object({
    nextPageCursor: z.string().optional(),
    list: z.array(z.object({
      symbol: z.string().min(1),
      status: z.string(),
      contractType: z.string(),
      baseCoin: z.string().min(1),
      quoteCoin: z.string().min(1),
    })),
  }),
});

export interface BinanceFuturesSymbol {
  symbol: string;
  contractType: string;
  baseAsset: string;
  quoteAsset: string;
  lastPrice: number | null;
  priceChangePercent24h: number | null;
  quoteVolume24h: number;
  tradeCount24h: number;
  dataProvider?: string;
}

export interface BinanceContractMetadata {
  symbol: string;
  status: string;
  contractType: 'PERPETUAL';
  baseAsset: string;
  quoteAsset: 'USDT';
  onboardDate: number | null;
}

export function parseBinanceUsdtPerpetuals(body: unknown): BinanceContractMetadata[] {
  const parsed = exchangeInfoSchema.safeParse(body);
  if (!parsed.success) throw new BinanceMarketDataError('Binance returned invalid exchange information.');
  return parsed.data.symbols
    .filter((contract) =>
      contract.contractType === 'PERPETUAL' &&
      contract.quoteAsset === 'USDT' &&
      /^[\p{L}\p{N}]{2,30}$/u.test(contract.symbol) &&
      /^[\p{L}\p{N}]{1,20}$/u.test(contract.baseAsset) &&
      contract.symbol === `${contract.baseAsset}${contract.quoteAsset}`,
    )
    .map((contract) => ({
      symbol: contract.symbol,
      status: contract.status,
      contractType: 'PERPETUAL',
      baseAsset: contract.baseAsset,
      quoteAsset: 'USDT',
      onboardDate: contract.onboardDate ?? null,
    }));
}

export function classifyBinanceExchangeInfoStatus(status: number): 'rate_limit' | 'access_restricted' | 'retryable' | 'client_error' {
  if (status === 418 || status === 429) return 'rate_limit';
  if (status === 401 || status === 403 || status === 451) return 'access_restricted';
  if (status === 408 || status >= 500) return 'retryable';
  return 'client_error';
}

export function classifyExchangeInfoBody(body: string): string {
  const text = body.toLowerCase();
  if (text.includes('restricted location')) return 'restricted_location';
  if (text.includes('error 1020') || text.includes('error 1010') || text.includes('attention required')) return 'edge_block';
  if (text.includes('cloudflare') && text.includes('<html')) return 'edge_block';
  if (text.includes('way too many') || text.includes('"-1003"') || text.includes('-1003')) return 'rate_limit_body';
  if (text.includes('<html')) return 'html_block';
  if (text.includes('"code"') || text.includes('"msg"')) return 'binance_json';
  if (!text.trim()) return 'empty';
  return 'unclassified';
}

export function sanitizeExchangeInfoDiagnostic(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

export function formatExchangeInfoHttpFailure(input: {
  status: number;
  server: string | null;
  cfRay: string | null;
  body: string;
}): string {
  const kind = classifyBinanceExchangeInfoStatus(input.status);
  const bodyClass = classifyExchangeInfoBody(input.body);
  const server = sanitizeExchangeInfoDiagnostic(input.server ?? '');
  const ray = sanitizeExchangeInfoDiagnostic(input.cfRay ?? '').slice(0, 32);
  const excerpt = sanitizeExchangeInfoDiagnostic(input.body);
  const origin = [
    kind,
    bodyClass,
    server ? `server=${server}` : '',
    ray ? `cf-ray=${ray}` : '',
  ].filter(Boolean).join(', ');
  const bodyText = excerpt ? ` body=${excerpt}` : '';
  return `Binance exchange information failed with HTTP ${input.status} (${origin}). Existing scanner settings were left unchanged.${bodyText}`.slice(0, 380);
}

export function classifyExchangeInfoFailure(error: unknown, statusCode?: number): string {
  const status = statusCode ? ` HTTP ${statusCode}` : '';
  if (error instanceof BinanceMarketDataError) return error.message;
  const name = error instanceof Error && error.name ? error.name : 'Error';
  const message = error instanceof Error ? error.message : 'Unknown exchange information failure.';
  return `Binance exchange information is temporarily unavailable${status} (${name}: ${message.replace(/[\r\n]/g, ' ').slice(0, 160)}).`;
}

export async function fetchBinanceUsdtPerpetuals(
  request: typeof fetch = globalThis.fetch,
  options: { now?: number; forceRefresh?: boolean } = {},
): Promise<BinanceContractMetadata[]> {
  const now = options.now ?? Date.now();
  if (
    request === globalThis.fetch &&
    !options.forceRefresh &&
    liveCatalogCache &&
    now < liveCatalogCache.expiresAt
  ) {
    return liveCatalogCache.contracts;
  }

  const existingInFlight = inFlightExchangeInfoByFetch.get(request);
  if (existingInFlight) return existingInFlight;

  const task = (async (): Promise<BinanceContractMetadata[]> => {
    let lastError: unknown;
    let lastStatus: number | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetchWithBackoff(request, `${BINANCE_FUTURES_BASE_URL}/fapi/v1/exchangeInfo`);
        if (!response.ok) {
          lastStatus = response.status;
          const body = await response.text().catch(() => '');
          const kind = classifyBinanceExchangeInfoStatus(response.status);
          throw Object.assign(
            new BinanceMarketDataError(formatExchangeInfoHttpFailure({
              status: response.status,
              server: response.headers.get('server'),
              cfRay: response.headers.get('cf-ray'),
              body,
            })),
            { blocked: kind !== 'retryable', retryable: kind === 'retryable' },
          );
        }
        const contracts = parseBinanceUsdtPerpetuals(await response.json());
        if (request === globalThis.fetch) {
          const fetchedAt = options.now ?? Date.now();
          liveCatalogCache = {
            contracts,
            fetchedAt,
            expiresAt: fetchedAt + CATALOG_CACHE_TTL_MS,
          };
        }
        return contracts;
      } catch (error) {
        lastError = error;
        const cooldown = error instanceof Error && error.name === 'BinanceCooldownError';
        const blocked = Boolean(error && typeof error === 'object' && 'blocked' in error && error.blocked);
        if (cooldown || blocked || attempt === 2) break;
        const backoffMs = 200 * (2 ** attempt) + Math.floor(Math.random() * 100);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
    const failure = lastError instanceof BinanceMarketDataError
      ? lastError
      : new BinanceMarketDataError(classifyExchangeInfoFailure(lastError, lastStatus));
    const message = failure.message;
    recordDiagnosticEvent({
      service: 'binance',
      component: 'exchange-info',
      operation: 'GET /fapi/v1/exchangeInfo',
      severity: 'error',
      status: 'failed',
      request_host: 'fapi.binance.com',
      request_path: '/fapi/v1/exchangeInfo',
      http_status: lastStatus ?? null,
      error_code: lastError instanceof Error ? lastError.name : 'Error',
      sanitized_error_message: message,
      response_classification: /html_block|server=cloudflare/i.test(message)
        ? 'cloudflare_edge_block_html'
        : /rate_limit|HTTP 429|HTTP 418/.test(message)
          ? 'binance_rate_limit_json'
          : classifyExchangeInfoBody(message),
      retryable: classifyBinanceExchangeInfoStatus(lastStatus ?? 0) === 'retryable',
      attempt_number: 1,
      remediation_hint: 'Existing scanner settings were left unchanged.',
    });
    throw failure;
  })();

  inFlightExchangeInfoByFetch.set(request, task);
  try {
    return await task;
  } finally {
    if (inFlightExchangeInfoByFetch.get(request) === task) {
      inFlightExchangeInfoByFetch.delete(request);
    }
  }
}

export interface FuturesMarketSnapshot {
  exchange: 'BINANCE' | 'BYBIT';
  market: 'USDⓈ-M FUTURES' | 'USDT LINEAR PERPETUALS';
  source: string;
  updatedAt: string;
  symbols: BinanceFuturesSymbol[];
}

export interface FuturesMarketsProvider {
  list(): Promise<FuturesMarketSnapshot>;
}

export class BinanceMarketDataError extends Error {
  constructor(message = 'Live public futures market data is temporarily unavailable.') {
    super(message);
    this.name = 'BinanceMarketDataError';
  }
}

export class BinanceFuturesMarketsService implements FuturesMarketsProvider {
  private cached: { expiresAt: number; snapshot: FuturesMarketSnapshot } | null = null;

  constructor(
    private readonly request: typeof fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async list(): Promise<FuturesMarketSnapshot> {
    if (this.cached && this.cached.expiresAt > this.now()) return this.cached.snapshot;

    try {
      const [allContracts, tickerResponse] = await Promise.all([
        fetchBinanceUsdtPerpetuals(this.request, { now: this.now() }),
        fetchWithBackoff(this.request, `${BINANCE_FUTURES_BASE_URL}/fapi/v1/ticker/24hr`),
      ]);

      const tickerBody = await tickerResponse.json();
      const eligibleContracts = allContracts.filter((contract) => contract.status === 'TRADING');
      const tickerData = tickerSchema.safeParse(tickerBody);
      if (!tickerData.success) {
        throw new BinanceMarketDataError('Binance returned invalid public futures market data.');
      }

      const tickers = new Map(tickerData.data.map((ticker) => [ticker.symbol, ticker]));
      const symbols = eligibleContracts
        .map((contract) => {
          const ticker = tickers.get(contract.symbol);
          if (!ticker) {
            return {
              symbol: contract.symbol,
              contractType: contract.contractType,
              baseAsset: contract.baseAsset,
              quoteAsset: contract.quoteAsset,
              lastPrice: null,
              priceChangePercent24h: null,
              quoteVolume24h: 0,
              tradeCount24h: 0,
              dataProvider: 'BINANCE',
            };
          }
          return {
            symbol: contract.symbol,
            contractType: contract.contractType,
            baseAsset: contract.baseAsset,
            quoteAsset: contract.quoteAsset,
            lastPrice: Number(ticker.lastPrice),
            priceChangePercent24h: Number(ticker.priceChangePercent),
            quoteVolume24h: Number(ticker.quoteVolume),
            tradeCount24h: ticker.count,
            dataProvider: 'BINANCE',
          };
        })
        .sort(
          (left, right) =>
            left.quoteAsset.localeCompare(right.quoteAsset) ||
            right.quoteVolume24h - left.quoteVolume24h ||
            left.symbol.localeCompare(right.symbol),
        );

      if (symbols.length === 0) throw new BinanceMarketDataError('Binance returned no active futures markets.');

      const snapshot: FuturesMarketSnapshot = {
        exchange: 'BINANCE',
        market: 'USDⓈ-M FUTURES',
        source: `${BINANCE_FUTURES_BASE_URL}/fapi/v1/exchangeInfo and /fapi/v1/ticker/24hr`,
        updatedAt: new Date(this.now()).toISOString(),
        symbols,
      };
      this.cached = { expiresAt: this.now() + CACHE_DURATION_MS, snapshot };
      return snapshot;
    } catch (error) {
      if (error instanceof BinanceMarketDataError) throw error;
      throw new BinanceMarketDataError('Binance public futures market data is temporarily unavailable.');
    }
  }
}

export class BybitLinearFuturesMarketsService implements FuturesMarketsProvider {
  private cached: { expiresAt: number; snapshot: FuturesMarketSnapshot } | null = null;

  constructor(
    private readonly request: typeof fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async list(): Promise<FuturesMarketSnapshot> {
    if (this.cached && this.cached.expiresAt > this.now()) return this.cached.snapshot;
    try {
      const [instrumentsResponse, tickersResponse] = await Promise.all([
        fetchWithBackoff(this.request, `${BYBIT_BASE_URL}/v5/market/instruments-info?category=linear&limit=1000`),
        fetchWithBackoff(this.request, `${BYBIT_BASE_URL}/v5/market/tickers?category=linear`),
      ]);
      const [instrumentsBody, tickersBody] = await Promise.all([
        instrumentsResponse.json(),
        tickersResponse.json(),
      ]);
      const instruments = bybitInstrumentsSchema.safeParse(instrumentsBody);
      const tickers = bybitTickersSchema.safeParse(tickersBody);
      if (!instruments.success || !tickers.success || instruments.data.result.nextPageCursor) {
        throw new BinanceMarketDataError('Bybit returned incomplete public futures market data.');
      }
      const tickerBySymbol = new Map(tickers.data.result.list.map((ticker) => [ticker.symbol, ticker]));
      const symbols = instruments.data.result.list
        .filter((instrument) =>
          instrument.status === 'Trading' &&
          instrument.contractType === 'LinearPerpetual' &&
          instrument.quoteCoin === 'USDT'
        )
        .map((instrument) => {
          const ticker = tickerBySymbol.get(instrument.symbol);
          const lastPrice = Number(ticker?.lastPrice);
          const priceChangePercent24h = Number(ticker?.price24hPcnt) * 100;
          const quoteVolume24h = Number(ticker?.turnover24h);
          return {
            symbol: instrument.symbol,
            contractType: 'PERPETUAL',
            baseAsset: instrument.baseCoin,
            quoteAsset: instrument.quoteCoin,
            lastPrice: Number.isFinite(lastPrice) && lastPrice > 0 ? lastPrice : null,
            priceChangePercent24h: Number.isFinite(priceChangePercent24h) ? priceChangePercent24h : null,
            quoteVolume24h: Number.isFinite(quoteVolume24h) && quoteVolume24h >= 0 ? quoteVolume24h : 0,
            tradeCount24h: 0,
          };
        })
        .sort((left, right) =>
          right.quoteVolume24h - left.quoteVolume24h || left.symbol.localeCompare(right.symbol)
        );
      if (symbols.length === 0) {
        throw new BinanceMarketDataError('Bybit returned no eligible USDT perpetual markets.');
      }
      const snapshot: FuturesMarketSnapshot = {
        exchange: 'BYBIT',
        market: 'USDT LINEAR PERPETUALS',
        source: `${BYBIT_BASE_URL}/v5/market/instruments-info and /v5/market/tickers`,
        updatedAt: new Date(this.now()).toISOString(),
        symbols,
      };
      this.cached = { expiresAt: this.now() + CACHE_DURATION_MS, snapshot };
      return snapshot;
    } catch (error) {
      if (error instanceof BinanceMarketDataError) throw error;
      throw new BinanceMarketDataError('Bybit public futures market data is temporarily unavailable.');
    }
  }
}

export class PublicFuturesMarketsService implements FuturesMarketsProvider {
  constructor(
    private readonly primary: FuturesMarketsProvider = new BinanceFuturesMarketsService(),
    private readonly fallback: FuturesMarketsProvider = new BybitLinearFuturesMarketsService(),
  ) {}

  async list(): Promise<FuturesMarketSnapshot> {
    try {
      return await this.primary.list();
    } catch (primaryError) {
      try {
        return await this.fallback.list();
      } catch (fallbackError) {
        const primaryMessage = primaryError instanceof Error ? primaryError.message : 'unknown provider error';
        const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : 'unknown provider error';
        throw new BinanceMarketDataError(
          `Public futures data is unavailable. Binance: ${primaryMessage} Bybit: ${fallbackMessage}`,
        );
      }
    }
  }
}
