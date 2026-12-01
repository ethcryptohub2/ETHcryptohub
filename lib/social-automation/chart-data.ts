import type { Candle } from './charts/chart-generator';
import { binanceRateLimiter, fetchBinanceRest } from '../binance-rate-limit';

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
    const url = new URL('https://fapi.binance.com/fapi/v1/klines');
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('interval', interval);
    url.searchParams.set('limit', String(candleCount));
    url.searchParams.set('endTime', String(atTime));
    const response = await fetchBinanceRest(request, url, { weight: 1, timeoutMs: 10_000 });
    if (!response.ok) throw new Error(`Binance candle request failed with HTTP ${response.status}.`);
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) throw new Error('Binance returned invalid candle data.');
    const candles = payload.map((row) => {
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
    }).filter((candle) =>
      Number.isFinite(candle.openTime)
      && Number.isFinite(candle.closeTime)
      && candle.closeTime! <= atTime
      && Number.isFinite(candle.volume) && candle.volume >= 0
      && [candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(value) && value > 0),
    ).sort((left, right) => left.openTime - right.openTime);
    binanceRateLimiter.setCached(cacheKey, candles, 60_000);
    return candles;
  });
}
