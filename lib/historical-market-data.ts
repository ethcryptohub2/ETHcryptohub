import JSZip from 'jszip';
import { fetchBinanceRest } from './binance-rate-limit';
import {
  parseHistoricalKlines,
  type HistoricalCandle,
  type HistoricalTimeframe,
} from './historical-market-evidence';

/**
 * Licensing policy distinguishing non-commercial Binance Vision archives from
 * exchange-provided REST/WebSocket market data for permitted forward collection.
 */
export const HISTORICAL_DATA_LICENSING_POLICY = {
  binanceVision: {
    origin: 'https://data.binance.vision',
    dataset: 'Binance Public Data USD-M Futures Monthly & Daily Klines',
    license: 'CC BY-NC-SA 4.0',
    commercialUsePermitted: false,
    restriction: 'Non-Commercial only; blocked for commercial signal validation or production authorization.',
  },
  exchangeRestAndWebsocket: {
    restOrigin: 'https://fapi.binance.com',
    endpoint: '/fapi/v1/klines',
    provenance: 'BINANCE_FAPI_REST_KLINES',
    commercialUsePermitted: true,
    restriction: 'Subject to Binance Futures API terms, weight limits, and geo-eligibility.',
  },
} as const;

const timeframeMs: Record<HistoricalTimeframe, number> = {
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
};
const archiveCache = new Map<string, Promise<HistoricalCandle[] | null>>();

function monthKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function dateKey(date: Date) {
  return `${monthKey(date)}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchArchive(url: string, timeframe: HistoricalTimeframe): Promise<HistoricalCandle[] | null> {
  const cached = archiveCache.get(url);
  if (cached) return cached;

  const request = (async () => {
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetch(url, {
          headers: { Accept: 'application/zip' },
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        if (attempt === 1) throw new Error('BINANCE_USDM_ARCHIVE_NETWORK_ERROR');
        await sleep(500);
        continue;
      }

      if (response.status === 404) return null;
      if (response.ok) break;
      if (attempt === 1 || (response.status < 500 && response.status !== 429)) {
        throw new Error(`BINANCE_USDM_ARCHIVE_HTTP_${response.status}`);
      }
      const retryAfter = Number(response.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 30_000)
        : 1_000);
    }

    if (!response?.ok) throw new Error(`BINANCE_USDM_ARCHIVE_HTTP_${response?.status ?? 'UNKNOWN'}`);
    const zip = await JSZip.loadAsync(await response.arrayBuffer());
    const csvName = Object.keys(zip.files).find((name) => name.endsWith('.csv'));
    if (!csvName) throw new Error('BINANCE_USDM_ARCHIVE_CSV_MISSING');
    const csv = await zip.files[csvName]!.async('string');
    const rows = csv.split(/\r?\n/).flatMap((line) => {
      if (!line.trim()) return [];
      const row = line.split(',');
      return Number.isFinite(Number(row[0])) ? [row] : [];
    });
    const parsed = parseHistoricalKlines(rows, timeframe);
    if (!parsed) throw new Error('INVALID_BINANCE_USDM_ARCHIVE_KLINES');
    return parsed;
  })();

  archiveCache.set(url, request);
  try {
    return await request;
  } catch (error) {
    archiveCache.delete(url);
    throw error;
  }
}

/**
 * Fetches closed USD-M klines from Binance Vision archives (CC BY-NC-SA 4.0, non-commercial research only).
 */
export async function fetchClosedUsdmKlines(input: {
  symbol: string;
  timeframe: HistoricalTimeframe;
  earliestSignalMs: number;
  latestSignalMs: number;
  lookbackBars?: number;
}): Promise<HistoricalCandle[]> {
  if (!Number.isSafeInteger(input.earliestSignalMs) ||
      !Number.isSafeInteger(input.latestSignalMs) ||
      input.earliestSignalMs <= 0 ||
      input.latestSignalMs < input.earliestSignalMs) {
    throw new Error('INVALID_HISTORICAL_KLINE_RANGE');
  }
  const interval = timeframeMs[input.timeframe];
  const lookbackBars = input.lookbackBars ?? 400;
  if (!Number.isInteger(lookbackBars) || lookbackBars < 1 || lookbackBars > 1_000) {
    throw new Error('INVALID_HISTORICAL_KLINE_LOOKBACK');
  }

  const startTime = Math.max(0, input.earliestSignalMs - lookbackBars * interval);
  const currentMonth = monthKey(new Date());
  const firstDate = new Date(startTime);
  const lastDate = new Date(input.latestSignalMs);
  const candles: HistoricalCandle[] = [];
  const monthCursor = new Date(Date.UTC(firstDate.getUTCFullYear(), firstDate.getUTCMonth(), 1));
  const lastMonth = new Date(Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth(), 1));

  while (monthCursor <= lastMonth) {
    const month = monthKey(monthCursor);
    if (month < currentMonth) {
      const url = `https://data.binance.vision/data/futures/um/monthly/klines/${input.symbol}/${input.timeframe}/${input.symbol}-${input.timeframe}-${month}.zip`;
      const monthly = await fetchArchive(url, input.timeframe);
      if (!monthly) throw new Error('BINANCE_USDM_MONTHLY_ARCHIVE_MISSING');
      candles.push(...monthly);
    } else {
      const monthEnd = new Date(Date.UTC(
        monthCursor.getUTCFullYear(),
        monthCursor.getUTCMonth() + 1,
        0,
      ));
      const dayCursor = new Date(Math.max(firstDate.getTime(), monthCursor.getTime()));
      const dayEnd = new Date(Math.min(lastDate.getTime(), monthEnd.getTime()));
      while (dayCursor <= dayEnd) {
        const archiveDate = dateKey(dayCursor);
        const today = new Date();
        if (dayCursor.toISOString().slice(0, 10) < today.toISOString().slice(0, 10)) {
          const url = `https://data.binance.vision/data/futures/um/daily/klines/${input.symbol}/${input.timeframe}/${input.symbol}-${input.timeframe}-${archiveDate}.zip`;
          const daily = await fetchArchive(url, input.timeframe);
          if (daily) candles.push(...daily);
        }
        dayCursor.setUTCDate(dayCursor.getUTCDate() + 1);
      }
    }
    monthCursor.setUTCMonth(monthCursor.getUTCMonth() + 1);
  }

  candles.sort((left, right) => left.openTime - right.openTime);
  return candles.filter((candle) => candle.openTime >= startTime && candle.closeTime <= input.latestSignalMs);
}

/**
 * Fetches closed USD-M klines directly from Binance Futures exchange REST API (/fapi/v1/klines)
 * for permitted forward collection without relying on CC BY-NC-SA 4.0 Binance Vision archives.
 */
export async function fetchExchangeRestClosedUsdmKlines(
  input: {
    symbol: string;
    timeframe: HistoricalTimeframe;
    earliestSignalMs: number;
    latestSignalMs: number;
    lookbackBars?: number;
    nowMs?: number;
  },
  request: typeof fetch = globalThis.fetch,
): Promise<HistoricalCandle[]> {
  if (!Number.isSafeInteger(input.earliestSignalMs) ||
      !Number.isSafeInteger(input.latestSignalMs) ||
      input.earliestSignalMs <= 0 ||
      input.latestSignalMs < input.earliestSignalMs) {
    throw new Error('INVALID_HISTORICAL_KLINE_RANGE');
  }
  const interval = timeframeMs[input.timeframe];
  const lookbackBars = input.lookbackBars ?? 400;
  if (!Number.isInteger(lookbackBars) || lookbackBars < 1 || lookbackBars > 1_000) {
    throw new Error('INVALID_HISTORICAL_KLINE_LOOKBACK');
  }

  const nowMs = input.nowMs ?? Date.now();
  const effectiveEndMs = Math.min(input.latestSignalMs, nowMs - 1);
  const startTime = Math.max(0, input.earliestSignalMs - lookbackBars * interval);
  if (effectiveEndMs < startTime) return [];

  const candles: HistoricalCandle[] = [];
  const seenOpenTimes = new Set<number>();
  let cursorStart = startTime;
  const maxBatchLimit = 1_500;

  while (cursorStart <= effectiveEndMs) {
    const remainingBars = Math.ceil((effectiveEndMs - cursorStart + 1) / interval) + 1;
    const limit = Math.min(maxBatchLimit, Math.max(1, remainingBars));
    const weight = limit > 500 ? 5 : limit > 100 ? 2 : 1;
    const url = new URL('/fapi/v1/klines', HISTORICAL_DATA_LICENSING_POLICY.exchangeRestAndWebsocket.restOrigin);
    url.searchParams.set('symbol', input.symbol);
    url.searchParams.set('interval', input.timeframe);
    url.searchParams.set('startTime', String(cursorStart));
    url.searchParams.set('endTime', String(effectiveEndMs));
    url.searchParams.set('limit', String(limit));

    const response = await fetchBinanceRest(request, url, { weight, timeoutMs: 15_000 });
    if (!response.ok) {
      throw new Error(`BINANCE_FAPI_REST_HTTP_${response.status}`);
    }
    const raw: unknown = await response.json();
    if (!Array.isArray(raw) || raw.length === 0) break;

    const closedRaw = raw.filter(
      (row) => Array.isArray(row) && row.length >= 8 && Number(row[6]) <= effectiveEndMs,
    );
    const parsed = parseHistoricalKlines(closedRaw, input.timeframe);
    if (!parsed) {
      throw new Error('INVALID_BINANCE_FAPI_REST_KLINES');
    }
    for (const candle of parsed) {
      if (!seenOpenTimes.has(candle.openTime)) {
        seenOpenTimes.add(candle.openTime);
        candles.push(candle);
      }
    }
    const lastRawOpenTime = Number((raw.at(-1) as unknown[])[0]);
    if (!Number.isSafeInteger(lastRawOpenTime) || raw.length < limit) break;
    const nextCursor = lastRawOpenTime + interval;
    if (nextCursor <= cursorStart) break;
    cursorStart = nextCursor;
  }

  candles.sort((left, right) => left.openTime - right.openTime);
  return candles.filter((candle) => candle.openTime >= startTime && candle.closeTime <= effectiveEndMs);
}
