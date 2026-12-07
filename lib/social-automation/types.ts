export type SquareEventType =
  | 'ENTRY_READY' | 'ENTRY_TRIGGERED' | 'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT'
  | 'SL_HIT' | 'TRAILING_ACTIVATED' | 'TRAILING_UPDATED'
  | 'TRAILING_EXIT' | 'SIGNAL_EXPIRED' | 'SIGNAL_CANCELLED';

export interface SquareTemplateSettings {
  eventTemplates?: Partial<Record<SquareEventType, string>>;
  strategyHashtags?: Partial<Record<'STANDARD' | 'HIGH_RISK', string[]>>;
  eventHashtags?: Partial<Record<SquareEventType, string[]>>;
}

export type SquarePublishingMode = 'DRY_RUN' | 'MANUAL_APPROVAL' | 'AUTOMATIC_PUBLIC_POSTING';

export interface SquareSignalTechnicalIndicators {
  rsi?: number | null;
  adx?: number | null;
  supertrend?: string | null;
  emaDirection?: string | null;
  btcRegime?: string | null;
  vwap?: number | null;
  support?: number | null;
  resistance?: number | null;
  relativeVolume?: number | null;
  quoteVolume24h?: number | null;
}

export interface SquareSignalPayload {
  publicSignalId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  strategy: 'STANDARD' | 'HIGH_RISK';
  timeframe: string;
  entryPrice: number | string;
  entryZoneLow: number | string;
  entryZoneHigh: number | string;
  tp1: number | string;
  tp2: number | string;
  tp3: number | string | null;
  stopLoss: number | string;
  generatedAt: string;
  expiresAt: string;
  eventTimestamp?: string;
  achievedTargets?: Array<'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT'>;
  fixtureLabel?: string;
  eventPrice?: number | string | null;
  marketObservationOnly: boolean;
  qualityScore?: number | null;
  riskReward?: number | null;
  decisionStatus?: 'APPROVE' | 'REJECT' | 'WAIT' | null;
  aiVerdict?: 'APPROVE' | 'REJECT' | 'WAIT' | 'UNVERIFIED' | 'SKIPPED' | null;
  technicalSummary?: string | null;
  technicalIndicators?: SquareSignalTechnicalIndicators | null;
  demoMode?: boolean;
  environmentLabel?: string | null;
  exchangeEvidenceSource?: string | null;
  triggerPrice?: number | string | null;
  sourceEventType?: string | null;
  tickSize?: string | null;
  pricePrecision?: number | null;
}
