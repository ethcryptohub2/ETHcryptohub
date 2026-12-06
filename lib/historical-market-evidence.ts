import {
  calculateAdx,
  calculateAtr,
  calculateEma,
  calculateMacd,
  calculateRollingVwap,
  calculateRsi,
  calculateSupertrend,
  calculateSupportResistance,
  type MarketCandle,
} from '../smartexit/apps/api/src/services/market-scanner';

export type HistoricalTimeframe = '5m' | '15m' | '1h' | '4h';
export type HistoricalScannerType = 'STANDARD' | 'HIGH_RISK';

export type HistoricalCandle = MarketCandle & {
  open: number;
  quoteVolume: number;
};

export type HistoricalEvidenceResult =
  | {
      ok: true;
      observedAt: string;
      source: 'BINANCE_USDM_CLOSED_KLINES';
      indicatorSnapshot: Record<string, unknown>;
      volumeSnapshot: Record<string, unknown>;
      marketStructureSnapshot: Record<string, unknown>;
      derivativesSnapshot: Record<string, unknown>;
    }
  | {
      ok: false;
      reason: 'INVALID_TIMESTAMP' | 'INSUFFICIENT_CANDLES' | 'CANDLE_GAP' | 'INDICATOR_UNAVAILABLE';
    };

const timeframeMs: Record<HistoricalTimeframe, number> = {
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
};

export function parseHistoricalKlines(raw: unknown, timeframe: HistoricalTimeframe): HistoricalCandle[] | null {
  if (!Array.isArray(raw)) return null;
  const interval = timeframeMs[timeframe];
  const candles: HistoricalCandle[] = [];

  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 8) return null;
    const [openTime, open, high, low, close, volume, closeTime, quoteVolume] = row.map(Number);
    if (![openTime, open, high, low, close, volume, closeTime, quoteVolume].every(Number.isFinite) ||
        !Number.isSafeInteger(openTime) ||
        !Number.isSafeInteger(closeTime) ||
        closeTime !== openTime + interval - 1 ||
        open <= 0 ||
        high <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < low ||
        volume < 0 ||
        quoteVolume < 0) return null;
    candles.push({ openTime, open, high, low, close, volume, closeTime, quoteVolume });
  }

  candles.sort((left, right) => left.openTime - right.openTime);
  if (candles.some((candle, index) => index > 0 && candle.openTime === candles[index - 1]!.openTime)) return null;
  return candles;
}

function isContiguous(candles: HistoricalCandle[], interval: number): boolean {
  return candles.every((candle, index) =>
    index === 0 || candle.openTime - candles[index - 1]!.openTime === interval,
  );
}

function regime(changePercent: number): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  return changePercent > 0.2 ? 'BULLISH' : changePercent < -0.2 ? 'BEARISH' : 'NEUTRAL';
}

export function reconstructHistoricalMarketEvidence(input: {
  scannerType: HistoricalScannerType;
  timeframe: HistoricalTimeframe;
  side: 'LONG' | 'SHORT';
  signalTimeMs: number;
  entryPrice: number | null;
  symbolCandles: HistoricalCandle[];
  btcCandles: HistoricalCandle[];
}): HistoricalEvidenceResult {
  const interval = timeframeMs[input.timeframe];
  if (!Number.isSafeInteger(input.signalTimeMs) || input.signalTimeMs <= 0) {
    return { ok: false, reason: 'INVALID_TIMESTAMP' };
  }

  const symbolClosed = input.symbolCandles.filter((candle) => candle.closeTime <= input.signalTimeMs);
  const btcClosed = input.btcCandles.filter((candle) => candle.closeTime <= input.signalTimeMs);
  const bars24h = 86_400_000 / interval;
  const indicatorBarCount = input.scannerType === 'STANDARD' ? 400 : 100;
  const requiredSymbolBars = Math.max(indicatorBarCount, bars24h + 1);
  if (symbolClosed.length < requiredSymbolBars || btcClosed.length < bars24h + 1) {
    return { ok: false, reason: 'INSUFFICIENT_CANDLES' };
  }

  const symbolHistory = symbolClosed.slice(-requiredSymbolBars);
  const btcHistory = btcClosed.slice(-(bars24h + 1));
  if (!isContiguous(symbolHistory, interval) || !isContiguous(btcHistory, interval)) {
    return { ok: false, reason: 'CANDLE_GAP' };
  }

  const last = symbolHistory.at(-1)!;
  const btcLast = btcHistory.at(-1)!;
  const ageMs = input.signalTimeMs - last.closeTime;
  if (last.closeTime !== input.signalTimeMs ||
      btcLast.closeTime !== input.signalTimeMs ||
      ageMs < 0 ||
      ageMs > interval * 1.5) {
    return { ok: false, reason: 'INSUFFICIENT_CANDLES' };
  }

  const supertrendPeriod = input.scannerType === 'STANDARD' ? 10 : 7;
  const supertrendMultiplier = input.scannerType === 'STANDARD' ? 3 : 2;
  const supertrend = calculateSupertrend(symbolHistory, supertrendPeriod, supertrendMultiplier);
  const atr14 = calculateAtr(symbolHistory, 14);
  const ema9 = calculateEma(symbolHistory, 9);
  const ema20 = calculateEma(symbolHistory, 20);
  const ema50 = calculateEma(symbolHistory, 50);
  const ema100 = calculateEma(symbolHistory, 100);
  const ema200 = calculateEma(symbolHistory, 200);
  const rsi14 = calculateRsi(symbolHistory, 14);
  const macd = calculateMacd(symbolHistory);
  const vwap20 = calculateRollingVwap(symbolHistory, 20);
  const adx14 = calculateAdx(symbolHistory, 14);
  const volumeBaseline = symbolHistory.slice(-21, -1);
  const averageVolume = volumeBaseline.reduce((sum, candle) => sum + candle.volume, 0) / volumeBaseline.length;
  const relativeVolume = averageVolume > 0 ? last.volume / averageVolume : null;
  const volume24h = symbolHistory.slice(-bars24h);
  const quoteVolume24h = volume24h.reduce((sum, candle) => sum + candle.quoteVolume, 0);
  const btcStart = btcHistory[0]!.close;
  const btcChangePercent24h = btcStart > 0 ? ((btcLast.close - btcStart) / btcStart) * 100 : null;
  const symbolStart = volume24h[0]?.open;
  const priceChangePercent24h = symbolStart && symbolStart > 0
    ? ((last.close - symbolStart) / symbolStart) * 100
    : null;

  if (!supertrend ||
      atr14 === null ||
      ema9 === null ||
      ema20 === null ||
      rsi14 === null ||
      !macd ||
      vwap20 === null ||
      adx14 === null ||
      relativeVolume === null ||
      !Number.isFinite(relativeVolume) ||
      btcChangePercent24h === null ||
      !Number.isFinite(quoteVolume24h)) {
    return { ok: false, reason: 'INDICATOR_UNAVAILABLE' };
  }

  const emaDirection = input.scannerType === 'STANDARD'
    ? ema50 === null || ema100 === null || ema200 === null
      ? 'UNAVAILABLE'
      : last.close > ema9 && ema9 > ema20 && ema20 > ema50 && ema50 > ema100 && ema100 > ema200
        ? 'BULLISH'
        : last.close < ema9 && ema9 < ema20 && ema20 < ema50 && ema50 < ema100 && ema100 < ema200
          ? 'BEARISH'
          : 'MIXED'
    : ema9 > ema20 ? 'BULLISH' : ema9 < ema20 ? 'BEARISH' : 'MIXED';
  if (emaDirection === 'UNAVAILABLE') return { ok: false, reason: 'INDICATOR_UNAVAILABLE' };

  const structure = input.scannerType === 'STANDARD'
    ? calculateSupportResistance(symbolHistory, input.entryPrice ?? last.close)
    : { support: null, resistance: null };
  const priorBreakoutCandles = symbolHistory.slice(-21, -1);
  const breakoutLevel = input.side === 'LONG'
    ? Math.max(...priorBreakoutCandles.map((candle) => candle.high))
    : Math.min(...priorBreakoutCandles.map((candle) => candle.low));
  const structureAligned = input.scannerType === 'STANDARD'
    ? input.entryPrice !== null && structure.support !== null && structure.resistance !== null
      ? structure.support < input.entryPrice && structure.resistance > input.entryPrice
      : null
    : input.side === 'LONG' ? last.close > breakoutLevel : last.close < breakoutLevel;
  const btcRegime = regime(btcChangePercent24h);
  const observedAt = new Date(last.closeTime).toISOString();
  const context = {
    atr: supertrend.atr,
    atr14,
    supertrend: supertrend.direction,
    supertrendDirection: supertrend.direction,
    emaDirection,
    rsi: rsi14,
    macdLine: macd.line,
    macdSignal: macd.signal,
    macdHistogram: macd.histogram,
    adx: adx14,
    vwap: vwap20,
    ema9,
    ema20,
    ema50,
    ema100,
    ema200,
    quoteVolume24h,
    relativeVolume,
    btcRegime,
    btcDirection: btcRegime,
    btcChangePercent24h,
    priceChangePercent24h,
    structureAligned,
    support: structure.support,
    resistance: structure.resistance,
    breakoutLevel: input.scannerType === 'HIGH_RISK' ? breakoutLevel : null,
    source: 'BINANCE_USDM_CLOSED_KLINES',
    observedAt,
  };

  return {
    ok: true,
    observedAt,
    source: 'BINANCE_USDM_CLOSED_KLINES',
    indicatorSnapshot: {
      source: 'BINANCE_USDM_CLOSED_KLINES',
      timeframe: input.timeframe,
      observedAt,
      marketTimestamp: input.signalTimeMs,
      context,
      ema: { ema9, ema20, ema50, ema100, ema200, direction: emaDirection },
      indicators: {
        rsi14,
        macdLine: macd.line,
        macdSignal: macd.signal,
        macdHistogram: macd.histogram,
        adx14,
        rollingVwap20: vwap20,
        atr14,
      },
      supertrend: { direction: supertrend.direction, atr: supertrend.atr, period: supertrendPeriod, multiplier: supertrendMultiplier },
      quoteVolume24h,
      relativeVolume,
      btcRegime,
      btcDirection: btcRegime,
      priceChangePercent24h,
      supportResistance: {
        ...structure,
        source: 'BINANCE_USDM_CLOSED_KLINES',
      },
    },
    volumeSnapshot: {
      quoteVolume24h,
      relativeVolume,
      source: 'BINANCE_USDM_CLOSED_KLINES',
      observedAt,
      windowBars: bars24h,
    },
    marketStructureSnapshot: {
      support: structure.support,
      resistance: structure.resistance,
      breakoutLevel: input.scannerType === 'HIGH_RISK' ? breakoutLevel : null,
      structureAligned,
      timeframe: input.timeframe,
      side: input.side,
      source: 'BINANCE_USDM_CLOSED_KLINES',
      observedAt,
    },
    derivativesSnapshot: {
      btcRegime,
      btcChangePercent24h,
      source: 'BINANCE_USDM_CLOSED_KLINES',
      observedAt,
    },
  };
}
