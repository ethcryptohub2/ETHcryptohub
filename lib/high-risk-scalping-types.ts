export const SCALPING_TIMEFRAMES = ['1m', '3m', '5m', '15m'] as const;
export type ScalpingTimeframe = typeof SCALPING_TIMEFRAMES[number];
export type ScalpingSide = 'LONG' | 'SHORT';

export interface HighRiskScalpingSettings {
  enabled: boolean;
  enabledTimeframes: ScalpingTimeframe[];
  minimumSetupScore: number;
  minimumQuoteVolume: number;
  minimumRelativeVolume: number;
  entryValidityMinutes: Record<ScalpingTimeframe, number>;
  signalValidityMinutes: Record<ScalpingTimeframe, number>;
}

export interface ScalpingSetup {
  signalKey: string;
  symbol: string;
  timeframe: ScalpingTimeframe;
  side: ScalpingSide;
  score: number;
  entryPrice: number;
  entryZoneLow: number;
  entryZoneHigh: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3?: number | null;
  lastPrice: number;
  candleOpenAt: string;
  context: {
    rsi: number;
    relativeVolume: number;
    quoteVolume24h: number | null;
    atr: number | null;
    ema9: number;
    ema20: number;
    macdLine: number;
    macdSignal: number;
    macdHistogram: number;
    vwap: number;
    adx: number;
    supertrend: 'BULLISH' | 'BEARISH';
    btcDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE';
    breakoutLevel: number;
    structureAligned: boolean | null;
    warning: 'HIGH RISK · informational only; no order is placed.';
  };
}

export interface StoredScalpingSignal extends ScalpingSetup {
  id: string;
  tp3: number | null;
  generatedAt: string;
  entryExpiresAt: string;
  expiresAt: string;
  lifecycleStatus: 'ACTIVE' | 'MISSED' | 'EXPIRED' | 'INVALIDATED' | 'ENTRY_INVALIDATED' | 'COMPLETED' |
    'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT' | 'STOP_LOSS_HIT' | 'AMBIGUOUS';
  userState: 'ENTERED' | 'CLOSED' | null;
  qualityDecision?: {
    qualityScore: number;
    decisionStatus: string;
    deterministicApproved: boolean;
    shadowMode: boolean;
    reasons: string[];
    aiStatus: string | null;
    aiVerdict: string | null;
  } | null;
}
