import { query } from './db';

// Inline tick-size quantization utilities (independent of trading-execution.ts)
function floorToStep(value: number, step: string): string {
  if (!Number.isFinite(value) || value <= 0 || !/^\d+(?:\.\d+)?$/.test(step))
    throw new Error('Invalid price or tick size.');
  const places = Math.max(step.split('.')[1]?.length ?? 0, 0);
  const scale = 10 ** places;
  const scaledValue = BigInt(Math.floor(value * scale + Number.EPSILON));
  const scaledStep = BigInt(Math.round(Number(step) * scale));
  if (scaledStep <= 0n) throw new Error('Invalid tick size.');
  const rounded = (scaledValue / scaledStep) * scaledStep;
  const integer = rounded / BigInt(scale);
  const fraction = String(rounded % BigInt(scale)).padStart(places, '0');
  return places ? `${integer}.${fraction}`.replace(/\.?0+$/, '') : String(integer);
}

function ceilToStep(value: number, step: string): string {
  if (!Number.isFinite(value) || value <= 0 || !/^\d+(?:\.\d+)?$/.test(step))
    throw new Error('Invalid price or tick size.');
  const places = Math.max(step.split('.')[1]?.length ?? 0, 0);
  const scale = 10 ** places;
  const scaledValue = BigInt(Math.ceil(value * scale - Number.EPSILON));
  const scaledStep = BigInt(Math.round(Number(step) * scale));
  if (scaledStep <= 0n) throw new Error('Invalid tick size.');
  const rounded = ((scaledValue + scaledStep - 1n) / scaledStep) * scaledStep;
  const integer = rounded / BigInt(scale);
  const fraction = String(rounded % BigInt(scale)).padStart(places, '0');
  return places ? `${integer}.${fraction}`.replace(/\.?0+$/, '') : String(integer);
}

export type ProgressiveStage =
  | 'STAGE_0_ENTRY'
  | 'STAGE_1_RISK_REDUCED_50'
  | 'STAGE_2_FEE_ADJUSTED_BREAKEVEN'
  | 'STAGE_3_PROFIT_LOCK_10'
  | 'STAGE_4_PROFIT_LOCK_40'
  | 'STAGE_5_TRAILING_ACTIVE'
  | 'STAGE_6_TP2_HOLD'
  | 'STAGE_7_TP3_EXIT';

export interface AdaptiveProtectionConfig {
  masterEnabled: boolean;
  shadowMode: boolean;
  emergencyStopKillSwitch: boolean;
  allowedUserIds: number[];
  standardStrategyEnabled: boolean;
  highRiskStrategyEnabled: boolean;
  threshold25RiskReductionPct: number; // default: 50.00
  threshold50BreakevenEnabled: boolean; // default: true
  feeAdjustedBreakevenBufferPct: number; // default: 0.100 (0.10%)
  threshold75LockDistancePct: number; // default: 10.00
  threshold90LockDistancePct: number; // default: 40.00
  minSlAdjustmentIntervalSeconds: number; // default: 15
  minPriceMovementPct: number; // default: 0.100
  trailingCallbackRate: number; // default: 1.00
  updatedAt?: string;
}

export interface TradeProgressContext {
  executionId: number | string;
  userId?: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  strategy?: 'STANDARD' | 'HIGH_RISK_SCALPING' | string;
  actualEntryPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  originalStopLoss: number;
  currentStopLoss: number;
  currentMarkPrice: number;
  tickSize: string | number;
  maxFavorableProgress: number;
  maxFavorablePrice?: number | null;
  currentStage: ProgressiveStage;
  lastSlUpdateAt?: Date | string | null;
  tp1Reached?: boolean;
  tp2Reached?: boolean;
  tp3Reached?: boolean;
}

export interface ProgressiveEvaluationResult {
  progress: number;
  effectiveMaxProgress: number;
  mfePrice: number;
  mfePercent: number;
  stage: ProgressiveStage;
  stageChanged: boolean;
  rawCandidateStopPrice: number;
  quantizedStopPrice: string;
  shouldUpdateStop: boolean;
  skipReason: string | null;
  validationDetails: {
    triggerSideValid: boolean;
    ratchetValid: boolean;
    minDistanceValid: boolean;
    minIntervalValid: boolean;
    minMovementValid: boolean;
  };
}

export const DEFAULT_ADAPTIVE_CONFIG: AdaptiveProtectionConfig = {
  masterEnabled: false,
  shadowMode: true,
  emergencyStopKillSwitch: false,
  allowedUserIds: [],
  standardStrategyEnabled: true,
  highRiskStrategyEnabled: true,
  threshold25RiskReductionPct: 50.0,
  threshold50BreakevenEnabled: true,
  feeAdjustedBreakevenBufferPct: 0.10,
  threshold75LockDistancePct: 10.0,
  threshold90LockDistancePct: 40.0,
  minSlAdjustmentIntervalSeconds: 15,
  minPriceMovementPct: 0.10,
  trailingCallbackRate: 1.0,
};

/**
 * Normalizes price progress toward TP1 from actual entry fill price.
 * LONG:  (markPrice - actualEntryPrice) / (tp1Price - actualEntryPrice)
 * SHORT: (actualEntryPrice - markPrice) / (actualEntryPrice - tp1Price)
 */
export function calculateNormalizedProgress(
  side: 'LONG' | 'SHORT',
  actualEntryPrice: number,
  tp1Price: number,
  markPrice: number,
): number {
  if (actualEntryPrice <= 0 || tp1Price <= 0 || markPrice <= 0) return 0;
  const targetDistance = Math.abs(tp1Price - actualEntryPrice);
  if (targetDistance <= 0) return 0;

  if (side === 'LONG') {
    return (markPrice - actualEntryPrice) / targetDistance;
  } else {
    return (actualEntryPrice - markPrice) / targetDistance;
  }
}

/**
 * Calculates Maximum Favorable Excursion (MFE) in price units and percentage.
 */
export function calculateMfe(
  side: 'LONG' | 'SHORT',
  actualEntryPrice: number,
  markPrice: number,
  previousFavorablePrice?: number | null,
): { mfePrice: number; mfePercent: number } {
  if (actualEntryPrice <= 0) return { mfePrice: actualEntryPrice, mfePercent: 0 };

  let mfePrice = previousFavorablePrice && previousFavorablePrice > 0 ? previousFavorablePrice : actualEntryPrice;
  if (side === 'LONG') {
    mfePrice = Math.max(mfePrice, markPrice);
    const mfePercent = ((mfePrice - actualEntryPrice) / actualEntryPrice) * 100;
    return { mfePrice, mfePercent: Math.max(0, mfePercent) };
  } else {
    mfePrice = Math.min(mfePrice, markPrice);
    const mfePercent = ((actualEntryPrice - mfePrice) / actualEntryPrice) * 100;
    return { mfePrice, mfePercent: Math.max(0, mfePercent) };
  }
}

/**
 * Evaluates candidate stop loss price based on progress stage.
 */
export function computeProgressiveCandidateStopPrice(
  stage: ProgressiveStage,
  side: 'LONG' | 'SHORT',
  actualEntryPrice: number,
  tp1Price: number,
  originalStopLoss: number,
  config: AdaptiveProtectionConfig = DEFAULT_ADAPTIVE_CONFIG,
): number {
  const targetDistance = Math.abs(tp1Price - actualEntryPrice);

  switch (stage) {
    case 'STAGE_1_RISK_REDUCED_50': {
      // Reduce initial stop-loss risk by configured percentage (default 50%)
      const riskFraction = (config.threshold25RiskReductionPct ?? 50.0) / 100.0;
      if (side === 'LONG') {
        const initialRisk = actualEntryPrice - originalStopLoss;
        const reducedRisk = initialRisk * (1.0 - riskFraction);
        return actualEntryPrice - reducedRisk;
      } else {
        const initialRisk = originalStopLoss - actualEntryPrice;
        const reducedRisk = initialRisk * (1.0 - riskFraction);
        return actualEntryPrice + reducedRisk;
      }
    }
    case 'STAGE_2_FEE_ADJUSTED_BREAKEVEN': {
      // Fee-adjusted break-even protection
      const feeBuffer = (config.feeAdjustedBreakevenBufferPct ?? 0.10) / 100.0;
      if (side === 'LONG') {
        return actualEntryPrice * (1.0 + feeBuffer);
      } else {
        return actualEntryPrice * (1.0 - feeBuffer);
      }
    }
    case 'STAGE_3_PROFIT_LOCK_10': {
      // Lock configured percentage of entry-to-TP1 distance (default 10%)
      const lockFraction = (config.threshold75LockDistancePct ?? 10.0) / 100.0;
      if (side === 'LONG') {
        return actualEntryPrice + targetDistance * lockFraction;
      } else {
        return actualEntryPrice - targetDistance * lockFraction;
      }
    }
    case 'STAGE_4_PROFIT_LOCK_40': {
      // Lock configured percentage of entry-to-TP1 distance (default 40%)
      const lockFraction = (config.threshold90LockDistancePct ?? 40.0) / 100.0;
      if (side === 'LONG') {
        return actualEntryPrice + targetDistance * lockFraction;
      } else {
        return actualEntryPrice - targetDistance * lockFraction;
      }
    }
    case 'STAGE_5_TRAILING_ACTIVE':
    case 'STAGE_6_TP2_HOLD':
    case 'STAGE_7_TP3_EXIT':
    case 'STAGE_0_ENTRY':
    default:
      return originalStopLoss;
  }
}

/**
 * Determines stage based on effective maximum progress toward TP1.
 * Ratchet rule: Stage only advances, never regresses.
 */
export function determineProgressiveStage(
  effectiveProgress: number,
  currentStage: ProgressiveStage = 'STAGE_0_ENTRY',
  tpMilestones: { tp1Reached?: boolean; tp2Reached?: boolean; tp3Reached?: boolean } = {},
): ProgressiveStage {
  if (tpMilestones.tp3Reached || currentStage === 'STAGE_7_TP3_EXIT') {
    return 'STAGE_7_TP3_EXIT';
  }
  if (tpMilestones.tp2Reached || currentStage === 'STAGE_6_TP2_HOLD') {
    return 'STAGE_6_TP2_HOLD';
  }
  if (tpMilestones.tp1Reached || effectiveProgress >= 1.0 || currentStage === 'STAGE_5_TRAILING_ACTIVE') {
    return 'STAGE_5_TRAILING_ACTIVE';
  }

  // Progressive sub-milestone hierarchy
  let candidateStage: ProgressiveStage = 'STAGE_0_ENTRY';
  if (effectiveProgress >= 0.90) {
    candidateStage = 'STAGE_4_PROFIT_LOCK_40';
  } else if (effectiveProgress >= 0.75) {
    candidateStage = 'STAGE_3_PROFIT_LOCK_10';
  } else if (effectiveProgress >= 0.50) {
    candidateStage = 'STAGE_2_FEE_ADJUSTED_BREAKEVEN';
  } else if (effectiveProgress >= 0.25) {
    candidateStage = 'STAGE_1_RISK_REDUCED_50';
  }

  // Ratchet: ensure candidateStage is >= currentStage in sequence
  const stageWeights: Record<ProgressiveStage, number> = {
    STAGE_0_ENTRY: 0,
    STAGE_1_RISK_REDUCED_50: 1,
    STAGE_2_FEE_ADJUSTED_BREAKEVEN: 2,
    STAGE_3_PROFIT_LOCK_10: 3,
    STAGE_4_PROFIT_LOCK_40: 4,
    STAGE_5_TRAILING_ACTIVE: 5,
    STAGE_6_TP2_HOLD: 6,
    STAGE_7_TP3_EXIT: 7,
  };

  return stageWeights[candidateStage] >= stageWeights[currentStage] ? candidateStage : currentStage;
}

/**
 * Quantizes price to exchange tickSize safely.
 * For LONG stops, floorToStep ensures stop is rounded conservatively downward (safer trigger).
 * For SHORT stops, ceilToStep ensures stop is rounded conservatively upward (safer trigger).
 */
export function quantizeStopPrice(
  side: 'LONG' | 'SHORT',
  rawPrice: number,
  tickSize: string | number,
): string {
  const tick = String(tickSize);
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return String(Math.max(0.0001, rawPrice));
  return side === 'LONG' ? floorToStep(rawPrice, tick) : ceilToStep(rawPrice, tick);
}

/**
 * Core Evaluation Engine: Calculates progress, MFE, candidate stop, and validates safety.
 */
export function evaluateAdaptiveProtection(
  ctx: TradeProgressContext,
  config: AdaptiveProtectionConfig = DEFAULT_ADAPTIVE_CONFIG,
  now: Date = new Date(),
): ProgressiveEvaluationResult {
  // 1. Calculate current progress and update MFE
  const currentProgress = calculateNormalizedProgress(
    ctx.side,
    ctx.actualEntryPrice,
    ctx.tp1Price,
    ctx.currentMarkPrice,
  );
  const effectiveMaxProgress = Math.max(ctx.maxFavorableProgress ?? 0, currentProgress);
  const { mfePrice, mfePercent } = calculateMfe(
    ctx.side,
    ctx.actualEntryPrice,
    ctx.currentMarkPrice,
    ctx.maxFavorablePrice,
  );

  // 2. Determine target stage
  const newStage = determineProgressiveStage(effectiveMaxProgress, ctx.currentStage, {
    tp1Reached: ctx.tp1Reached || effectiveMaxProgress >= 1.0,
    tp2Reached: ctx.tp2Reached,
    tp3Reached: ctx.tp3Reached,
  });
  const stageChanged = newStage !== ctx.currentStage;

  // 3. Compute raw candidate stop price
  const rawCandidateStopPrice = computeProgressiveCandidateStopPrice(
    newStage,
    ctx.side,
    ctx.actualEntryPrice,
    ctx.tp1Price,
    ctx.originalStopLoss,
    config,
  );

  // 4. Quantize to tick size
  const quantizedStopPrice = quantizeStopPrice(ctx.side, rawCandidateStopPrice, ctx.tickSize);
  const numQuantizedStop = Number(quantizedStopPrice);

  // 5. Validation Rules
  const tickNum = Number(ctx.tickSize);
  const minSafeDistance = Math.max(tickNum * 2, ctx.currentMarkPrice * 0.0005); // at least 2 ticks and 0.05%

  // A. Trigger side valid: Stop loss must remain strictly on the defensive side of current mark price
  const triggerSideValid = ctx.side === 'LONG'
    ? numQuantizedStop < ctx.currentMarkPrice
    : numQuantizedStop > ctx.currentMarkPrice;

  // B. Ratchet valid: Stop loss must improve or match existing stop, NEVER loosen!
  const ratchetValid = ctx.side === 'LONG'
    ? numQuantizedStop >= ctx.currentStopLoss
    : numQuantizedStop <= ctx.currentStopLoss;

  // C. Minimum safe trigger distance from current mark price
  const distanceToMark = Math.abs(ctx.currentMarkPrice - numQuantizedStop);
  const minDistanceValid = distanceToMark >= minSafeDistance;

  // D. Minimum SL adjustment interval (cooldown)
  let minIntervalValid = true;
  if (ctx.lastSlUpdateAt) {
    const lastUpdateMs = new Date(ctx.lastSlUpdateAt).getTime();
    const elapsedSeconds = (now.getTime() - lastUpdateMs) / 1000;
    if (elapsedSeconds < (config.minSlAdjustmentIntervalSeconds ?? 15)) {
      minIntervalValid = false;
    }
  }

  // E. Minimum price movement check (avoid micro-tick jitter)
  let minMovementValid = true;
  if (ctx.currentStopLoss > 0) {
    const slMovementPct = (Math.abs(numQuantizedStop - ctx.currentStopLoss) / ctx.currentStopLoss) * 100;
    if (slMovementPct < (config.minPriceMovementPct ?? 0.10) && !stageChanged) {
      minMovementValid = false;
    }
  }

  // 6. Overall Decision
  let shouldUpdateStop = false;
  let skipReason: string | null = null;

  if (newStage === 'STAGE_0_ENTRY' || newStage === 'STAGE_5_TRAILING_ACTIVE' || newStage === 'STAGE_6_TP2_HOLD' || newStage === 'STAGE_7_TP3_EXIT') {
    shouldUpdateStop = false;
    skipReason = newStage === 'STAGE_0_ENTRY'
      ? 'Progress below 25% threshold; maintaining original Stop Loss.'
      : `Stage ${newStage} handled by exchange trailing stop or TP3 order.`;
  } else if (!triggerSideValid) {
    shouldUpdateStop = false;
    skipReason = `Candidate stop ${numQuantizedStop} violates defensive side of mark price ${ctx.currentMarkPrice}.`;
  } else if (!ratchetValid) {
    shouldUpdateStop = false;
    skipReason = `Candidate stop ${numQuantizedStop} violates ratchet protection (current stop: ${ctx.currentStopLoss}).`;
  } else if (!minDistanceValid) {
    shouldUpdateStop = false;
    skipReason = `Candidate stop ${numQuantizedStop} is too close to mark price ${ctx.currentMarkPrice} (distance ${distanceToMark.toFixed(4)} < min safe distance ${minSafeDistance.toFixed(4)}).`;
  } else if (!minIntervalValid && !stageChanged) {
    shouldUpdateStop = false;
    skipReason = `Cooldown active: minimum adjustment interval of ${config.minSlAdjustmentIntervalSeconds}s not elapsed.`;
  } else if (!minMovementValid && !stageChanged) {
    shouldUpdateStop = false;
    skipReason = `Stop movement is below minimum threshold of ${config.minPriceMovementPct}%.`;
  } else if (numQuantizedStop === ctx.currentStopLoss) {
    shouldUpdateStop = false;
    skipReason = 'Candidate stop is identical to current stop loss.';
  } else {
    shouldUpdateStop = true;
    skipReason = null;
  }

  return {
    progress: currentProgress,
    effectiveMaxProgress,
    mfePrice,
    mfePercent,
    stage: newStage,
    stageChanged,
    rawCandidateStopPrice,
    quantizedStopPrice,
    shouldUpdateStop,
    skipReason,
    validationDetails: {
      triggerSideValid,
      ratchetValid,
      minDistanceValid,
      minIntervalValid,
      minMovementValid,
    },
  };
}

/**
 * Loads the active Adaptive Protection configuration from the database.
 */
export async function getAdaptiveProtectionSettings(): Promise<AdaptiveProtectionConfig> {
  try {
    const res = await query<Record<string, unknown>>('SELECT * FROM public.adaptive_protection_settings WHERE id = 1');
    if (res.rows[0]) {
      const r = res.rows[0];
      return {
        masterEnabled: Boolean(r.master_enabled),
        shadowMode: Boolean(r.shadow_mode),
        emergencyStopKillSwitch: Boolean(r.emergency_stop_kill_switch),
        allowedUserIds: Array.isArray(r.allowed_user_ids) ? r.allowed_user_ids.map(Number) : [],
        standardStrategyEnabled: Boolean(r.standard_strategy_enabled),
        highRiskStrategyEnabled: Boolean(r.high_risk_strategy_enabled),
        threshold25RiskReductionPct: Number(r.threshold_25_risk_reduction_pct ?? 50),
        threshold50BreakevenEnabled: Boolean(r.threshold_50_breakeven_enabled),
        feeAdjustedBreakevenBufferPct: Number(r.fee_adjusted_breakeven_buffer_pct ?? 0.10),
        threshold75LockDistancePct: Number(r.threshold_75_lock_distance_pct ?? 10),
        threshold90LockDistancePct: Number(r.threshold_90_lock_distance_pct ?? 40),
        minSlAdjustmentIntervalSeconds: Number(r.min_sl_adjustment_interval_seconds ?? 15),
        minPriceMovementPct: Number(r.min_price_movement_pct ?? 0.10),
        trailingCallbackRate: Number(r.trailing_callback_rate ?? 1.0),
        updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : undefined,
      };
    }
  } catch (err) {
    console.warn('[AdaptiveProtection] Could not load settings from DB, using defaults:', err);
  }
  return DEFAULT_ADAPTIVE_CONFIG;
}

/**
 * Saves updated Adaptive Protection configuration.
 */
export async function updateAdaptiveProtectionSettings(
  updates: Partial<AdaptiveProtectionConfig>,
): Promise<AdaptiveProtectionConfig> {
  const current = await getAdaptiveProtectionSettings();
  const merged: AdaptiveProtectionConfig = { ...current, ...updates };

  await query(
    `INSERT INTO public.adaptive_protection_settings (
       id, master_enabled, shadow_mode, emergency_stop_kill_switch,
       allowed_user_ids, standard_strategy_enabled, high_risk_strategy_enabled,
       threshold_25_risk_reduction_pct, threshold_50_breakeven_enabled, fee_adjusted_breakeven_buffer_pct,
       threshold_75_lock_distance_pct, threshold_90_lock_distance_pct,
       min_sl_adjustment_interval_seconds, min_price_movement_pct, trailing_callback_rate,
       updated_at
     ) VALUES (
       1, $1, $2, $3,
       $4, $5, $6,
       $7, $8, $9,
       $10, $11,
       $12, $13, $14,
       NOW()
     ) ON CONFLICT (id) DO UPDATE SET
       master_enabled = EXCLUDED.master_enabled,
       shadow_mode = EXCLUDED.shadow_mode,
       emergency_stop_kill_switch = EXCLUDED.emergency_stop_kill_switch,
       allowed_user_ids = EXCLUDED.allowed_user_ids,
       standard_strategy_enabled = EXCLUDED.standard_strategy_enabled,
       high_risk_strategy_enabled = EXCLUDED.high_risk_strategy_enabled,
       threshold_25_risk_reduction_pct = EXCLUDED.threshold_25_risk_reduction_pct,
       threshold_50_breakeven_enabled = EXCLUDED.threshold_50_breakeven_enabled,
       fee_adjusted_breakeven_buffer_pct = EXCLUDED.fee_adjusted_breakeven_buffer_pct,
       threshold_75_lock_distance_pct = EXCLUDED.threshold_75_lock_distance_pct,
       threshold_90_lock_distance_pct = EXCLUDED.threshold_90_lock_distance_pct,
       min_sl_adjustment_interval_seconds = EXCLUDED.min_sl_adjustment_interval_seconds,
       min_price_movement_pct = EXCLUDED.min_price_movement_pct,
       trailing_callback_rate = EXCLUDED.trailing_callback_rate,
       updated_at = NOW()`,
    [
      merged.masterEnabled,
      merged.shadowMode,
      merged.emergencyStopKillSwitch,
      merged.allowedUserIds,
      merged.standardStrategyEnabled,
      merged.highRiskStrategyEnabled,
      merged.threshold25RiskReductionPct,
      merged.threshold50BreakevenEnabled,
      merged.feeAdjustedBreakevenBufferPct,
      merged.threshold75LockDistancePct,
      merged.threshold90LockDistancePct,
      merged.minSlAdjustmentIntervalSeconds,
      merged.minPriceMovementPct,
      merged.trailingCallbackRate,
    ],
  );

  return getAdaptiveProtectionSettings();
}
