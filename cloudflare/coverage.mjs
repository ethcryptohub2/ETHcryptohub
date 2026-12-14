import { fetchAlternativePublicCandles } from '../lib/market-data-hub-client.ts';
import { sharedCandleCache } from '../lib/candle-cache.ts';

// Shadow coverage only. Never generate signals or touch Binance, including via redirects.
const origins = new Set(['https://api.bybit.com', 'https://www.okx.com', 'https://api.gateio.ws']);
const maxUniverseSize = 521;
const sliceSize = 2;

// Callers resume by carrying nextCursor forward with the same ordered universe.
export function planCoverageSlice(symbols, cursor = 0) {
  if (!Array.isArray(symbols) || symbols.length > maxUniverseSize ||
      new Set(symbols).size !== symbols.length ||
      symbols.some(s => typeof s !== 'string' || !/^[A-Z0-9]{1,26}USDT$/.test(s)) ||
      !Number.isSafeInteger(cursor) || cursor < 0 || cursor > symbols.length) {
    throw Error('Invalid coverage schedule');
  }
  const nextCursor = Math.min(cursor + sliceSize, symbols.length);
  return {
    symbols: symbols.slice(cursor, nextCursor),
    nextCursor,
    done: nextCursor === symbols.length,
  };
}

export function limitedFetch(transport, now = Date.now) {
  let remaining = 18;
  const cooldowns = new Map();
  const request = async (url, init) => {
    const { origin } = new URL(url);
    const requestStartedAt = now();
    if (!origins.has(origin) || remaining <= 0) throw Error('Provider unavailable');
    const cooldownUntil = cooldowns.get(origin) ?? 0;
    if (requestStartedAt < cooldownUntil) throw Error('Provider unavailable');
    if (cooldownUntil) cooldowns.delete(origin);
    remaining--;
    const response = await transport(url, { signal: init?.signal, redirect: 'error', method: 'GET' });
    if ([418, 429].includes(response.status)) {
      const retryAfter = response.headers.get('retry-after');
      const seconds = Number(retryAfter);
      const retryAt = Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000
        : Number.isFinite(Date.parse(retryAfter ?? ''))
          ? Date.parse(retryAfter ?? '') - now()
          : response.status === 418 ? 180_000 : 60_000;
      cooldowns.set(origin, now() + Math.max(15_000, Math.min(15 * 60_000, retryAt)));
    }
    return response;
  };
  request.beginSlice = () => { remaining = 18; };
  return request;
}

export function createCoverageScanner(transport = fetch) {
  const request = limitedFetch(transport);
  return async function scan(symbols) {
    if (!Array.isArray(symbols) || !symbols.length || symbols.length > 2 ||
        new Set(symbols).size !== symbols.length ||
        symbols.some(s => typeof s !== 'string' || !/^[A-Z0-9]{1,26}USDT$/.test(s))) {
      throw Error('Invalid scanner slice');
    }
    request.beginSlice();
    const rows = [];
    for (const symbol of symbols) {
      const now = Date.now();
      const closed = Math.floor(now / 900000) * 900000 - 1;
      const cached = ['BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC'].find(provider => {
        const entry = sharedCandleCache.assess(provider, symbol, '15m', now);
        return ['FRESH_LIVE', 'VALID_CACHED'].includes(entry.status) && !entry.hasGaps &&
          entry.candles.length >= 210 && entry.candles.at(-1)?.closeTime === closed;
      });
      const diagnostics = [];
      const result = cached ? null : await fetchAlternativePublicCandles(
        symbol, '15m', 210, request, 8000, undefined,
        ({ provider, outcome }) => diagnostics.push({ provider, outcome }),
      );
      const provider = cached || (result?.candles.at(-1)?.closeTime === closed ? result.provider : null);
      rows.push({ symbol, provider, closed, cached: Boolean(cached), diagnostics });
    }
    return rows;
  };
}

export const coverageSlice = (symbols, transport) => createCoverageScanner(transport)(symbols);
