import { binanceRateLimiter, fetchBinanceRest } from '../binance-rate-limit';

export interface SymbolPricePrecision {
  tickSize?: string | number | null;
  pricePrecision?: number | null;
}

const SYMBOL_PRECISION_CACHE_KEY = 'square-symbol-precision:all';
const SYMBOL_PRECISION_TTL_MS = 6 * 60 * 60 * 1000;

const symbolPrecisionCache = new Map<string, SymbolPricePrecision>();

export function getCachedSymbolPrecision(symbol: string): SymbolPricePrecision | null {
  const normalized = symbol.trim().toUpperCase();
  return symbolPrecisionCache.get(normalized) ?? null;
}

export function setCachedSymbolPrecision(symbol: string, precision: SymbolPricePrecision): void {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) return;
  symbolPrecisionCache.set(normalized, {
    tickSize: precision.tickSize ?? null,
    pricePrecision: precision.pricePrecision ?? null,
  });
}

export function clearSymbolPrecisionCache(): void {
  symbolPrecisionCache.clear();
  binanceRateLimiter.setCached(SYMBOL_PRECISION_CACHE_KEY, null, 1);
}

export function decimalsFromTickSize(tickSize: string | number): number | null {
  const raw = String(tickSize).trim();
  if (!raw) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;

  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const [, fraction = ''] = raw.split('.');
    const trimmed = fraction.replace(/0+$/, '');
    return Math.min(12, trimmed.length);
  }

  const sci = raw.match(/e-(\d+)$/i);
  if (sci) {
    return Math.min(12, Number(sci[1]));
  }

  const normalized = num.toFixed(12).replace(/0+$/, '');
  const [, fraction = ''] = normalized.split('.');
  return Math.min(12, fraction.length);
}

function stripTrailingDecimalZeros(formatted: string): string {
  if (!formatted.includes('.')) return formatted;
  return formatted.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

export function formatPriceWithPrecision(
  symbol: string,
  value: number | string,
  precision?: SymbolPricePrecision | null,
): string {
  const price = Number(value);
  if (!Number.isFinite(price)) return 'N/A';

  const resolved = precision ?? getCachedSymbolPrecision(symbol);
  if (resolved?.tickSize !== undefined && resolved.tickSize !== null) {
    const tick = Number(resolved.tickSize);
    const decimals = decimalsFromTickSize(resolved.tickSize);
    if (Number.isFinite(tick) && tick > 0 && decimals !== null) {
      const quantized = Math.round(price / tick) * tick;
      return stripTrailingDecimalZeros(quantized.toFixed(decimals));
    }
  }

  if (
    typeof resolved?.pricePrecision === 'number'
    && Number.isInteger(resolved.pricePrecision)
    && resolved.pricePrecision >= 0
  ) {
    const decimals = Math.min(12, resolved.pricePrecision);
    return stripTrailingDecimalZeros(price.toFixed(decimals));
  }

  const exact = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(exact)) {
    return stripTrailingDecimalZeros(exact);
  }

  const fallbackDecimals = Math.abs(price) < 1 ? 8 : Math.abs(price) < 100 ? 4 : 2;
  return stripTrailingDecimalZeros(price.toFixed(fallbackDecimals));
}

function parseExchangeInfoPrecision(body: unknown): Map<string, SymbolPricePrecision> {
  const result = new Map<string, SymbolPricePrecision>();
  if (!body || typeof body !== 'object' || !Array.isArray((body as { symbols?: unknown }).symbols)) {
    return result;
  }
  const symbols = (body as {
    symbols: Array<{
      symbol?: unknown;
      pricePrecision?: unknown;
      filters?: Array<{ filterType?: unknown; tickSize?: unknown }>;
    }>;
  }).symbols;

  for (const row of symbols) {
    if (typeof row?.symbol !== 'string' || !row.symbol) continue;
    const priceFilter = Array.isArray(row.filters)
      ? row.filters.find((filter) => filter?.filterType === 'PRICE_FILTER')
      : undefined;
    const tickSize = typeof priceFilter?.tickSize === 'string' && Number(priceFilter.tickSize) > 0
      ? priceFilter.tickSize
      : null;
    const pricePrecision = typeof row.pricePrecision === 'number' && Number.isInteger(row.pricePrecision) && row.pricePrecision >= 0
      ? row.pricePrecision
      : null;
    if (tickSize !== null || pricePrecision !== null) {
      const entry: SymbolPricePrecision = { tickSize, pricePrecision };
      result.set(row.symbol.toUpperCase(), entry);
      symbolPrecisionCache.set(row.symbol.toUpperCase(), entry);
    }
  }
  return result;
}

export async function fetchBinanceSymbolPrecisionMap(
  request: typeof fetch = globalThis.fetch,
): Promise<Map<string, SymbolPricePrecision>> {
  const cached = binanceRateLimiter.getCached<Array<[string, SymbolPricePrecision]>>(SYMBOL_PRECISION_CACHE_KEY);
  if (Array.isArray(cached) && cached.length > 0) {
    for (const [sym, prec] of cached) {
      symbolPrecisionCache.set(sym, prec);
    }
    return new Map(cached);
  }

  return binanceRateLimiter.dedupe(SYMBOL_PRECISION_CACHE_KEY, async () => {
    const origins = ['https://fapi.binance.com', 'https://demo-fapi.binance.com'];
    for (const origin of origins) {
      try {
        const url = `${origin}/fapi/v1/exchangeInfo`;
        const response = origin === 'https://fapi.binance.com'
          ? await fetchBinanceRest(request, url, { weight: 1, timeoutMs: 10_000 })
          : await request(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store' });
        if (!response.ok) continue;
        const parsed = parseExchangeInfoPrecision(await response.json());
        if (parsed.size > 0) {
          binanceRateLimiter.setCached(
            SYMBOL_PRECISION_CACHE_KEY,
            Array.from(parsed.entries()),
            SYMBOL_PRECISION_TTL_MS,
          );
          return parsed;
        }
      } catch {
        // Fall through to secondary host or graceful null fallback.
      }
    }
    return new Map<string, SymbolPricePrecision>();
  });
}

export async function resolveSymbolPrecision(
  symbol: string,
  request: typeof fetch = globalThis.fetch,
): Promise<SymbolPricePrecision | null> {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) return null;
  const cached = getCachedSymbolPrecision(normalized);
  if (cached) return cached;

  const map = await fetchBinanceSymbolPrecisionMap(request);
  return map.get(normalized) ?? null;
}
