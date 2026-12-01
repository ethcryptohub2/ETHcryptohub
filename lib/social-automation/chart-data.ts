import type { Candle } from './charts/chart-generator';
import { BinanceCooldownError, binanceRateLimiter, fetchBinanceRest } from '../binance-rate-limit';

function parseBinanceKlines(payload: unknown, atTime: number): Candle[] {
  if (!Array.isArray(payload)) throw new Error('Binance returned invalid candle data.');
  return payload
    .map((row) => {
      if (!Array.isArray(row) || row.length < 7) throw new Error('Binance returned an invalid candle row.');
      return {
        openTime: Number(row[0]),
        closeTime: Number(row[6]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
      };
    })
    .filter((candle) =>
      Number.isFinite(candle.openTime)
      && Number.isFinite(candle.closeTime)
      && candle.closeTime! <= atTime
      && Number.isFinite(candle.volume) && candle.volume >= 0
      && [candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(value) && value > 0),
    )
    .sort((left, right) => left.openTime - right.openTime);
}

function toBybitInterval(interval: string): { code: string; ms: number } | null {
  const map: Record<string, { code: string; ms: number }> = {
    '1m': { code: '1', ms: 60_000 },
    '3m': { code: '3', ms: 180_000 },
    '5m': { code: '5', ms: 300_000 },
    '15m': { code: '15', ms: 900_000 },
    '30m': { code: '30', ms: 1_800_000 },
    '1h': { code: '60', ms: 3_600_000 },
    '2h': { code: '120', ms: 7_200_000 },
    '4h': { code: '240', ms: 14_400_000 },
    '6h': { code: '360', ms: 21_600_000 },
    '12h': { code: '720', ms: 43_200_000 },
    '1d': { code: 'D', ms: 86_400_000 },
  };
  return map[interval] ?? null;
}

async function fetchBinanceHostCandles(
  origin: string,
  symbol: string,
  interval: string,
  candleCount: number,
  atTime: number,
  request: typeof fetch,
): Promise<Candle[]> {
  const url = new URL(`${origin}/fapi/v1/klines`);
  url.searchParams.set('symbol', symbol);
  url.searchParams.set('interval', interval);
  url.searchParams.set('limit', String(candleCount));
  url.searchParams.set('endTime', String(atTime));
  const response = origin === 'https://fapi.binance.com'
    ? await fetchBinanceRest(request, url, { weight: 1, timeoutMs: 10_000 })
    : await request(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store' });
  if (!response.ok) throw new Error(`Binance candle request failed with HTTP ${response.status}.`);
  return parseBinanceKlines(await response.json(), atTime);
}

async function fetchBybitLinearCandles(
  symbol: string,
  interval: string,
  candleCount: number,
  atTime: number,
  request: typeof fetch,
): Promise<Candle[]> {
  const bybitInterval = toBybitInterval(interval);
  if (!bybitInterval) {
    throw new Error(`Unsupported chart timeframe for failover: ${interval}.`);
  }
  const url = new URL('https://api.bybit.com/v5/market/kline');
  url.searchParams.set('category', 'linear');
  url.searchParams.set('symbol', symbol);
  url.searchParams.set('interval', bybitInterval.code);
  url.searchParams.set('limit', String(candleCount));
  url.searchParams.set('end', String(atTime));
  const response = await request(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store' });
  if (!response.ok) throw new Error(`Bybit candle request failed with HTTP ${response.status}.`);
  const payload = await response.json() as {
    retCode?: number;
    retMsg?: string;
    result?: { list?: unknown[] };
  };
  if (payload.retCode !== 0 || !Array.isArray(payload.result?.list)) {
    throw new Error(`Bybit candle response invalid: ${payload.retMsg ?? 'unknown'}.`);
  }
  return payload.result.list
    .map((row) => {
      if (!Array.isArray(row) || row.length < 6) return null;
      const openTime = Number(row[0]);
      const closeTime = openTime + bybitInterval.ms - 1;
      const candle: Candle = {
        openTime,
        closeTime,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
      };
      if (
        !Number.isFinite(candle.openTime)
        || !Number.isFinite(candle.closeTime)
        || candle.closeTime! > atTime
        || !Number.isFinite(candle.volume) || candle.volume < 0
        || ![candle.open, candle.high, candle.low, candle.close].every((v) => Number.isFinite(v) && v > 0)
      ) {
        return null;
      }
      return candle;
    })
    .filter((c): c is Candle => c !== null)
    .sort((left, right) => left.openTime - right.openTime);
}

export async function fetchSignalCandles(
  symbol: string,
  interval: string,
  limit: number,
  atTime: number,
  request: typeof fetch = globalThis.fetch,
): Promise<Candle[]> {
  const candleCount = Math.min(300, Math.max(20, limit));
  const cacheKey = `square-chart:${symbol}:${interval}:${candleCount}:${atTime}`;
  const cached = binanceRateLimiter.getCached<Candle[]>(cacheKey);
  if (cached) return cached;
  return binanceRateLimiter.dedupe(cacheKey, async () => {
    const errors: string[] = [];

    try {
      const candles = await fetchBinanceHostCandles('https://fapi.binance.com', symbol, interval, candleCount, atTime, request);
      if (candles.length >= 2) {
        binanceRateLimiter.setCached(cacheKey, candles, 60_000);
        return candles;
      }
      errors.push('Binance returned insufficient candles.');
    } catch (err) {
      if (err instanceof BinanceCooldownError) throw err;
      errors.push(err instanceof Error ? err.message : 'Binance fetch failed');
    }

    try {
      const demoCandles = await fetchBinanceHostCandles('https://demo-fapi.binance.com', symbol, interval, candleCount, atTime, request);
      if (demoCandles.length >= 2) {
        binanceRateLimiter.setCached(cacheKey, demoCandles, 60_000);
        return demoCandles;
      }
      errors.push('Binance Demo returned insufficient candles.');
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'Binance Demo fetch failed');
    }

    try {
      const bybitCandles = await fetchBybitLinearCandles(symbol, interval, candleCount, atTime, request);
      if (bybitCandles.length >= 2) {
        binanceRateLimiter.setCached(cacheKey, bybitCandles, 60_000);
        return bybitCandles;
      }
      errors.push('Bybit returned insufficient candles.');
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'Bybit fetch failed');
    }

    throw new Error(errors.join(' | '));
  });
}
