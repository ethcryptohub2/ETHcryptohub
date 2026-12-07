import { BinanceMarketScannerService, parseCandles } from '../smartexit/apps/api/src/services/market-scanner';
import type { FuturesMarketSnapshot } from '../smartexit/apps/api/src/services/binance-futures-markets';
import { analyzeHighRiskScalpingSetup } from './high-risk-scalping';
import type { HighRiskScalpingSettings } from './high-risk-scalping-types';
import { evaluateSignalQuality } from './signal-quality-supervisor';

export type HistoricalBtcContext = {
  observedAt: number;
  changePercent: number;
  regime?: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE';
};

type HistoricalInput = {
  asOf: number;
  eligibleAt: number;
  eligibleUntil: number | null;
  provenance?: string;
  allowSyntheticDiagnostic?: boolean;
  market: FuturesMarketSnapshot;
  candles: readonly unknown[];
  minimumStandardScore: number;
  highRiskSettings: HighRiskScalpingSettings;
  btcContext?: HistoricalBtcContext;
} & (
  | { strategy: 'STANDARD'; timeframe: '15m' }
  | { strategy: 'HIGH_RISK'; timeframe: '5m'; btcContext: HistoricalBtcContext }
  | { strategy: 'A2_PULLBACK'; timeframe: '15m' | '5m'; baseStrategy?: 'STANDARD' | 'HIGH_RISK'; pullbackFraction?: number }
);

export function isSyntheticSource(source: string | undefined, provenance: string | undefined): boolean {
  const combined = `${source ?? ''} ${provenance ?? ''}`.toLowerCase();
  return combined.includes('synthetic') || combined.includes('pseudo-random') || combined.includes('mock');
}

export async function qualifyHistoricalSignal(input: HistoricalInput) {
  const { asOf, eligibleAt, eligibleUntil, market, timeframe } = input;
  const synthetic = isSyntheticSource(market.source, input.provenance);
  if (synthetic && input.allowSyntheticDiagnostic !== true) {
    throw new RangeError('Synthetic market data cannot be qualified for genuine performance claims.');
  }
  const size = timeframe === '15m' ? 900_000 : 300_000;
  const observedAt = Date.parse(market.updatedAt);
  const instrument = market.symbols[0];
  if (![asOf, eligibleAt, observedAt].every(value => Number.isSafeInteger(value) && value >= 0) ||
      eligibleAt > asOf || (eligibleUntil !== null && (!Number.isSafeInteger(eligibleUntil) || asOf >= eligibleUntil)) ||
      observedAt > asOf || asOf - observedAt > size || market.symbols.length !== 1 || !instrument ||
      !/^[A-Z0-9]{1,20}USDT$/.test(instrument.symbol) || instrument.quoteAsset !== 'USDT' ||
      instrument.contractType !== 'PERPETUAL' || instrument.lastPrice === null || instrument.lastPrice <= 0 ||
      instrument.quoteVolume24h < 0 || instrument.tradeCount24h < 0 ||
      ![instrument.lastPrice, instrument.quoteVolume24h, instrument.priceChangePercent24h, instrument.tradeCount24h].every(Number.isFinite)) {
    throw new RangeError('Point-in-time market metadata is invalid or unavailable.');
  }
  if (!input.candles.every(row => Array.isArray(row) && Number.isSafeInteger(row[6]))) {
    throw new RangeError('Historical candle timestamps are invalid.');
  }
  const raw = input.candles.filter(row => Array.isArray(row) && row[6] < asOf);
  const closed = parseCandles(raw);
  if (!closed || closed.length < 200 || closed.length > 400 || closed.length !== raw.length ||
      closed.at(-1)?.closeTime !== Math.floor(asOf / size) * size - 1 ||
      closed.some((bar, index) => !Number.isSafeInteger(bar.openTime) || bar.openTime < 0 ||
        bar.openTime % size !== 0 || bar.closeTime !== bar.openTime + size - 1 ||
        bar.low <= 0 || bar.low > bar.close || bar.close > bar.high || bar.volume < 0 ||
        (index > 0 && bar.openTime !== closed[index - 1]!.openTime + size))) {
    throw new RangeError('Historical qualification requires contiguous and fully closed candles.');
  }

  let btcRegime: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE' = 'UNAVAILABLE';
  if (input.btcContext) {
    const { observedAt: btcObservedAt, changePercent, regime } = input.btcContext;
    if (!Number.isSafeInteger(btcObservedAt) || btcObservedAt < 0 || btcObservedAt > asOf ||
        asOf - btcObservedAt > size || !Number.isFinite(changePercent)) {
      throw new RangeError('Point-in-time BTC context is invalid or unavailable.');
    }
    btcRegime = regime ?? (changePercent > 0.2 ? 'BULLISH' : changePercent < -0.2 ? 'BEARISH' : 'NEUTRAL');
  }

  const effectiveStrategy = input.strategy === 'A2_PULLBACK'
    ? (input.baseStrategy ?? (timeframe === '5m' ? 'HIGH_RISK' : 'STANDARD'))
    : input.strategy;

  if (effectiveStrategy === 'HIGH_RISK') {
    const { highRiskSettings } = input;
    const btcDirection = btcRegime;
    const setup = highRiskSettings.enabled && highRiskSettings.enabledTimeframes.includes(timeframe) &&
      instrument.quoteVolume24h >= highRiskSettings.minimumQuoteVolume
      ? analyzeHighRiskScalpingSetup({ symbol: instrument.symbol, timeframe, candles: closed,
        price: instrument.lastPrice, quoteVolume24h: instrument.quoteVolume24h,
        btcDirection, settings: highRiskSettings, now: asOf }) : null;

    const shadowQuality = setup
      ? evaluateSignalQuality({
          scannerType: 'HIGH_RISK',
          symbol: instrument.symbol,
          side: setup.side,
          timeframe,
          generatedAtMs: asOf - 1,
          evaluatedAtMs: asOf,
          entryPrice: setup.entryPrice,
          stopLoss: setup.stop,
          tp1: setup.tp1,
          tp2: setup.tp2,
          tp3: setup.tp3 ?? setup.tp2,
          setupScore: setup.score,
          quoteVolume24h: instrument.quoteVolume24h,
          relativeVolume: setup.context.relativeVolume,
          atr: setup.context.atr,
          supertrend: setup.context.supertrend,
          emaDirection: setup.context.ema9 > setup.context.ema20 ? 'BULLISH' : setup.context.ema9 < setup.context.ema20 ? 'BEARISH' : 'MIXED',
          btcRegime,
          structureAligned: setup.context.structureAligned,
          rsi: setup.context.rsi,
          macdLine: setup.context.macdLine,
          macdSignal: setup.context.macdSignal,
          macdHistogram: setup.context.macdHistogram,
          adx: setup.context.adx,
          vwap: setup.context.vwap,
          ema9: setup.context.ema9,
          ema20: setup.context.ema20,
          priceChangePercent24h: instrument.priceChangePercent24h,
          duplicate: false,
          approvedToday: 0,
          consecutiveLosses: 0,
        })
      : null;

    if (input.strategy === 'A2_PULLBACK') {
      const a2Plan = setup ? buildA2PlanFromSetup(instrument.symbol, timeframe, 'HIGH_RISK', asOf, size, setup.side, setup.entryPrice, setup.stop, setup.tp1, setup.tp2, setup.tp3 ?? setup.tp2, input.pullbackFraction ?? 0.33) : null;
      return { strategy: input.strategy, validForMarketPerformanceClaims: !synthetic, setup, shadowQuality, a2Plan, btcRegime };
    }
    return { strategy: input.strategy, validForMarketPerformanceClaims: !synthetic, setup, shadowQuality, btcRegime };
  }

  const scanner = new BinanceMarketScannerService({ list: async () => market }, async request => {
    const url = new URL(String(request));
    if (url.pathname !== '/fapi/v1/klines' || url.searchParams.get('symbol') !== instrument.symbol ||
        url.searchParams.get('interval') !== timeframe) throw new Error('Unexpected historical market request.');
    return Response.json(raw);
  }, () => asOf);
  const result = await scanner.scan({
    quoteAsset: 'USDT', timeframe, symbols: [instrument.symbol], minimumVolume: 10_000_000,
    limit: 1, atrPeriod: 10, multiplier: 3, maxAgeSeconds: size / 1000, minimumScore: input.minimumStandardScore,
  });
  const candidate = result.candidates[0] ?? null;
  const shadowQuality = candidate && candidate.status === 'READY' && candidate.setup && candidate.side !== 'WAIT'
    ? evaluateSignalQuality({
        scannerType: 'STANDARD',
        symbol: candidate.symbol,
        side: candidate.side,
        timeframe: candidate.timeframe,
        generatedAtMs: asOf - 1,
        evaluatedAtMs: asOf,
        entryPrice: candidate.setup.entryPrice,
        stopLoss: candidate.setup.initialStop,
        tp1: candidate.setup.tp1,
        tp2: candidate.setup.tp2,
        tp3: candidate.setup.tp3,
        setupScore: candidate.score.value,
        quoteVolume24h: candidate.quoteVolume24h,
        relativeVolume: candidate.relativeVolume,
        atr: candidate.supertrend.atr,
        supertrend: candidate.supertrend.direction,
        emaDirection: candidate.ema.direction,
        btcRegime,
        structureAligned: candidate.supportResistance.support !== null && candidate.supportResistance.resistance !== null
          ? candidate.supportResistance.support < candidate.setup.entryPrice &&
            candidate.supportResistance.resistance > candidate.setup.entryPrice
          : true,
        rsi: candidate.indicators.rsi14,
        macdLine: candidate.indicators.macdLine,
        macdSignal: candidate.indicators.macdSignal,
        macdHistogram: candidate.indicators.macdHistogram,
        adx: candidate.indicators.adx14,
        vwap: candidate.indicators.rollingVwap20,
        ema9: candidate.ema.ema9,
        ema20: candidate.ema.ema20,
        ema50: candidate.ema.ema50,
        ema200: candidate.ema.ema200,
        support: candidate.supportResistance.support,
        resistance: candidate.supportResistance.resistance,
        priceChangePercent24h: candidate.priceChangePercent24h,
        duplicate: false,
        approvedToday: 0,
        consecutiveLosses: 0,
      })
    : null;

  if (input.strategy === 'A2_PULLBACK') {
    const a2Plan = candidate && candidate.status === 'READY' && candidate.setup && candidate.side !== 'WAIT'
      ? buildA2PlanFromSetup(
          candidate.symbol,
          timeframe,
          'STANDARD',
          asOf,
          size,
          candidate.side,
          candidate.setup.entryPrice,
          candidate.setup.initialStop,
          candidate.setup.tp1,
          candidate.setup.tp2,
          candidate.setup.tp3,
          input.pullbackFraction ?? 0.33,
        )
      : null;
    return { strategy: input.strategy, validForMarketPerformanceClaims: !synthetic, candidate, a2Plan, shadowQuality, btcRegime };
  }
  return { strategy: input.strategy, validForMarketPerformanceClaims: !synthetic, candidate, shadowQuality, btcRegime };
}

function buildA2PlanFromSetup(
  symbol: string,
  timeframe: '5m' | '15m',
  strategy: 'STANDARD' | 'HIGH_RISK',
  generatedAt: number,
  timeframeMs: number,
  side: 'LONG' | 'SHORT',
  entryRef: number,
  stop: number,
  tp1: number,
  tp2: number,
  tp3: number,
  pullbackFraction: number,
) {
  const direction = side === 'LONG' ? 1 : -1;
  const risk = direction * (entryRef - stop);
  if (risk <= 0) return null;
  const limitPrice = entryRef - direction * pullbackFraction * risk;
  if (limitPrice <= 0 || direction * (limitPrice - stop) <= 0) return null;
  return {
    id: `A2_PULLBACK:${strategy}:${symbol}:${timeframe}:${generatedAt}`,
    strategy,
    side,
    generatedAt,
    timeframeMs,
    entryRef,
    limitPrice,
    stop,
    tp1,
    tp2,
    tp3,
    pullbackFraction,
  };
}
