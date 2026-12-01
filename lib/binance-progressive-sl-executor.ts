import crypto from 'node:crypto';
import { z } from 'zod';
import { query } from './db';
import {
  BinanceFuturesError,
  createBinanceEnvironmentAdapter,
} from './binance-futures';
import {
  buildCloseAllAlgoOrderParameters,
  cancelBinanceAlgoOrder,
  listOpenBinanceAlgoOrders,
  submitAndVerifyBinanceAlgoOrder,
} from './binance-algo-orders';
import {
  type ProgressiveEvaluationResult,
  type ProgressiveStage,
  type AdaptiveProtectionConfig,
  getAdaptiveProtectionSettings,
} from './adaptive-profit-protection';

export interface ProtectedExecutionRecord {
  id: number | string;
  user_id: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  strategy: string;
  entry_price: string | number;
  actual_fill_price: string | number;
  quantity: string | number;
  stop_loss: string | number;
  tp1_price: string | number;
  tp2_price: string | number;
  tp3_price: string | number;
  sl_order_id?: string | null;
  sl_client_algo_id?: string | null;
  tp_order_id?: string | null;
  tp_client_algo_id?: string | null;
  trailing_order_id?: string | null;
  trailing_client_algo_id?: string | null;
  progressive_sl_stage: ProgressiveStage;
  progressive_sl_price?: string | number | null;
  progressive_sl_order_id?: string | null;
  progressive_sl_client_algo_id?: string | null;
  last_progressive_sl_update_at?: string | Date | null;
  max_favorable_progress?: string | number | null;
  max_favorable_price?: string | number | null;
  mfe_percent?: string | number | null;
  tp1_reached_at?: string | Date | null;
  tp2_reached_at?: string | Date | null;
  tp3_reached_at?: string | Date | null;
}

export function mapStageToEventType(stage: ProgressiveStage): string {
  switch (stage) {
    case 'STAGE_1_RISK_REDUCED_50':
      return 'PROGRESSIVE_SL_REDUCED_50';
    case 'STAGE_2_FEE_ADJUSTED_BREAKEVEN':
      return 'PROGRESSIVE_SL_BREAKEVEN';
    case 'STAGE_3_PROFIT_LOCK_10':
      return 'PROGRESSIVE_SL_PROFIT_LOCK_10';
    case 'STAGE_4_PROFIT_LOCK_40':
      return 'PROGRESSIVE_SL_PROFIT_LOCK_40';
    default:
      return 'PROGRESSIVE_SL_UPDATED';
  }
}

export interface SlReplacementResult {
  status: 'UPDATED' | 'SHADOW_RECORDED' | 'SKIPPED' | 'FAILED';
  action: string;
  newOrderId?: string;
  newClientAlgoId?: string;
  newStopPrice?: string;
  stage?: ProgressiveStage;
  error?: string;
}

/**
 * Reconciles open position amount on Binance Futures Demo.
 * Returns null if position cannot be verified.
 */
export async function getBinanceDemoPosition(
  adapter: Awaited<ReturnType<typeof createBinanceEnvironmentAdapter>>,
  symbol: string,
): Promise<{ amount: number; rawAmount: string } | null> {
  try {
    const raw: unknown = await adapter.request('GET', '/fapi/v3/positionRisk', { symbol });
    const rows = z
      .array(
        z.object({
          symbol: z.string(),
          positionAmt: z.string().regex(/^-?\d+(?:\.\d+)?$/),
        }),
      )
      .parse(raw);
    const pos = rows.find((r) => r.symbol === symbol);
    if (!pos) return null;
    return {
      amount: Number(pos.positionAmt),
      rawAmount: pos.positionAmt,
    };
  } catch (err) {
    console.warn(`[ProgressiveSL] Error fetching position for ${symbol}:`, err);
    return null;
  }
}

/**
 * Safely replaces the exchange Stop Loss order with a tighter Progressive Stop Loss.
 *
 * Safety Invariants:
 * 1. Checks master_enabled, shadow_mode, emergency kill switch.
 * 2. Verifies user & strategy whitelist.
 * 3. Asserts ratchet rule: LONG stop never decreases, SHORT stop never increases.
 * 4. Asserts candidate stop remains strictly on defensive side of current mark price.
 * 5. Reconciles open position quantity on Binance before modifying orders.
 * 6. Places and verifies NEW Stop Loss order on Binance BEFORE cancelling old stop.
 * 7. Records execution update and lifecycle event.
 */
export async function executeProgressiveSlUpdate(
  execution: ProtectedExecutionRecord,
  evalResult: ProgressiveEvaluationResult,
  currentMarkPrice: number,
  config?: AdaptiveProtectionConfig,
): Promise<SlReplacementResult> {
  const activeConfig = config ?? (await getAdaptiveProtectionSettings());

  // 1. Check emergency kill switch
  if (activeConfig.emergencyStopKillSwitch || process.env.SMARTEXIT_EMERGENCY_STOP === 'true') {
    return {
      status: 'SKIPPED',
      action: 'Emergency protection kill switch is ACTIVE. Retaining existing protection.',
    };
  }

  // 2. Check strategy permission
  const strat = (execution.strategy || 'STANDARD').toUpperCase();
  if (strat === 'STANDARD' && !activeConfig.standardStrategyEnabled) {
    return { status: 'SKIPPED', action: 'Standard strategy adaptive protection is disabled.' };
  }
  if (strat === 'HIGH_RISK_SCALPING' && !activeConfig.highRiskStrategyEnabled) {
    return { status: 'SKIPPED', action: 'High-risk strategy adaptive protection is disabled.' };
  }

  // 3. Check user permission whitelist
  if (
    Array.isArray(activeConfig.allowedUserIds) &&
    activeConfig.allowedUserIds.length > 0 &&
    !activeConfig.allowedUserIds.includes(Number(execution.user_id))
  ) {
    return {
      status: 'SKIPPED',
      action: `User ${execution.user_id} not in adaptive protection experimental whitelist.`,
    };
  }

  // 4. Validate evaluation result
  if (!evalResult.shouldUpdateStop) {
    return {
      status: 'SKIPPED',
      action: evalResult.skipReason || 'Evaluation concluded no update needed.',
    };
  }

  const candidateStopNum = Number(evalResult.quantizedStopPrice);
  const currentStopNum = Number(execution.stop_loss);

  // 5. Strict Ratchet Protection Assertion
  if (execution.side === 'LONG') {
    if (candidateStopNum < currentStopNum) {
      throw new Error(`CRITICAL RATCHET VIOLATION: LONG stop ${candidateStopNum} is lower than current stop ${currentStopNum}.`);
    }
    if (candidateStopNum >= currentMarkPrice) {
      throw new Error(`CRITICAL TRIGGER VIOLATION: LONG stop ${candidateStopNum} >= current mark price ${currentMarkPrice}.`);
    }
  } else {
    if (candidateStopNum > currentStopNum) {
      throw new Error(`CRITICAL RATCHET VIOLATION: SHORT stop ${candidateStopNum} is higher than current stop ${currentStopNum}.`);
    }
    if (candidateStopNum <= currentMarkPrice) {
      throw new Error(`CRITICAL TRIGGER VIOLATION: SHORT stop ${candidateStopNum} <= current mark price ${currentMarkPrice}.`);
    }
  }

  // 6. Handle SHADOW MODE (Zero Exchange Mutations)
  if (activeConfig.shadowMode || !activeConfig.masterEnabled) {
    // In shadow mode, we persist MFE and record a shadow event
    try {
      await query(
        `UPDATE public.trade_executions
            SET max_favorable_progress = $1,
                max_favorable_price = $2,
                mfe_percent = $3,
                updated_at = NOW()
          WHERE id = $4`,
        [evalResult.effectiveMaxProgress, evalResult.mfePrice, evalResult.mfePercent, execution.id],
      );

      await query(
        `INSERT INTO public.trade_lifecycle_events (
           execution_id, user_id, symbol, event_type, source,
           order_type, side, price, event_time, created_at, payload
         ) VALUES (
           $1, $2, $3, 'SHADOW_PROGRESSIVE_SL_EVALUATED', 'INFERRED_SHADOW',
           'STOP_MARKET', $4, $5, NOW(), NOW(), $6
         ) ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
        [
          execution.id,
          execution.user_id,
          execution.symbol,
          execution.side === 'LONG' ? 'SELL' : 'BUY',
          evalResult.quantizedStopPrice,
          JSON.stringify({
            stage: evalResult.stage,
            oldStopLoss: execution.stop_loss,
            candidateStopLoss: evalResult.quantizedStopPrice,
            currentMarkPrice,
            progress: evalResult.progress,
            effectiveMaxProgress: evalResult.effectiveMaxProgress,
            mfePercent: evalResult.mfePercent,
            reason: activeConfig.shadowMode ? 'SHADOW_MODE_ACTIVE' : 'MASTER_DISABLED',
          }),
        ],
      );
    } catch (err) {
      console.warn('[ProgressiveSL] Failed to record shadow lifecycle event:', err);
    }

    return {
      status: 'SHADOW_RECORDED',
      action: `Shadow candidate stop ${evalResult.quantizedStopPrice} recorded (Stage: ${evalResult.stage}). Zero exchange orders placed.`,
      newStopPrice: evalResult.quantizedStopPrice,
      stage: evalResult.stage,
    };
  }

  // 7. LIVE DEMO EXCHANGE ORDER MODIFICATION
  const adapter = await createBinanceEnvironmentAdapter(execution.user_id, 'DEMO');

  // Verify open position quantity on Binance
  const pos = await getBinanceDemoPosition(adapter, execution.symbol);
  if (!pos || pos.amount === 0) {
    return {
      status: 'SKIPPED',
      action: `Binance reported zero position for ${execution.symbol}. Stop replacement aborted to prevent naked order.`,
    };
  }

  // Verify position side
  const expectedPositive = execution.side === 'LONG';
  const isPositive = pos.amount > 0;
  if (expectedPositive !== isPositive) {
    return {
      status: 'FAILED',
      action: `Position side mismatch on Binance for ${execution.symbol}: expected ${execution.side}, actual positionAmt ${pos.rawAmount}.`,
    };
  }

  // Generate idempotent client algo ID for new progressive SL
  const newClientAlgoId = `psl${crypto.randomBytes(6).toString('hex')}`;
  const orderSide = execution.side === 'LONG' ? 'SELL' : 'BUY';

  const orderParams = buildCloseAllAlgoOrderParameters({
    symbol: execution.symbol,
    side: orderSide,
    type: 'STOP_MARKET',
    triggerPrice: evalResult.quantizedStopPrice,
    clientAlgoId: newClientAlgoId,
  });

  // A. Submit and verify new Stop Loss on Binance
  let newAlgoId: string;
  try {
    newAlgoId = await submitAndVerifyBinanceAlgoOrder(adapter, orderParams, {
      maxQueryRetries: 4,
      retryDelayMs: 300,
    });
  } catch (submitErr) {
    const errorMsg = submitErr instanceof Error ? submitErr.message : String(submitErr);
    console.error(`[ProgressiveSL] Binance rejected new SL order for ${execution.symbol}:`, errorMsg);
    return {
      status: 'FAILED',
      action: `Failed to place new progressive Stop Loss: ${errorMsg}. Existing SL remains active.`,
      error: errorMsg,
    };
  }

  // B. Cancel old Stop Loss order ONLY after new one is verified
  const oldAlgoId = execution.progressive_sl_order_id || execution.sl_order_id;
  if (oldAlgoId && String(oldAlgoId) !== String(newAlgoId)) {
    try {
      await cancelBinanceAlgoOrder(adapter, execution.symbol, String(oldAlgoId));
      console.log(`[ProgressiveSL] Successfully canceled previous SL order ${oldAlgoId} for ${execution.symbol}.`);
    } catch (cancelErr) {
      console.warn(`[ProgressiveSL] Notice: old SL order ${oldAlgoId} cancellation returned:`, cancelErr);
      // Even if old order was already canceled or filled, position is protected by new tighter stop
    }
  }

  // C. Update database execution record
  await query(
    `UPDATE public.trade_executions
        SET stop_loss = $1,
            progressive_sl_stage = $2,
            progressive_sl_price = $1,
            progressive_sl_order_id = $3,
            progressive_sl_client_algo_id = $4,
            last_progressive_sl_update_at = NOW(),
            max_favorable_progress = $5,
            max_favorable_price = $6,
            mfe_percent = $7,
            updated_at = NOW()
      WHERE id = $8`,
    [
      evalResult.quantizedStopPrice,
      evalResult.stage,
      newAlgoId,
      newClientAlgoId,
      evalResult.effectiveMaxProgress,
      evalResult.mfePrice,
      evalResult.mfePercent,
      execution.id,
    ],
  );

  // D. Insert verified lifecycle event
  const eventType = mapStageToEventType(evalResult.stage);
  await query(
    `INSERT INTO public.trade_lifecycle_events (
       execution_id, user_id, symbol, event_type, source,
       exchange_order_id, client_order_id, order_type, side,
       price, event_time, created_at, payload
     ) VALUES (
       $1, $2, $3, $4, 'EXCHANGE_VERIFIED',
       $5, $6, 'STOP_MARKET', $7,
       $8, NOW(), NOW(), $9
     ) ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
    [
      execution.id,
      execution.user_id,
      execution.symbol,
      eventType,
      newAlgoId,
      newClientAlgoId,
      orderSide,
      evalResult.quantizedStopPrice,
      JSON.stringify({
        stage: evalResult.stage,
        oldStopLoss: execution.stop_loss,
        newStopLoss: evalResult.quantizedStopPrice,
        currentMarkPrice,
        progress: evalResult.progress,
        effectiveMaxProgress: evalResult.effectiveMaxProgress,
        mfePrice: evalResult.mfePrice,
        mfePercent: evalResult.mfePercent,
        newAlgoId,
        newClientAlgoId,
        previousAlgoId: oldAlgoId,
      }),
    ],
  );

  return {
    status: 'UPDATED',
    action: `Stop loss tightened from ${execution.stop_loss} to ${evalResult.quantizedStopPrice} (${evalResult.stage}). Order ${newAlgoId} verified.`,
    newOrderId: newAlgoId,
    newClientAlgoId,
    newStopPrice: evalResult.quantizedStopPrice,
    stage: evalResult.stage,
  };
}
