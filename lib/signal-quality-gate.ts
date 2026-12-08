import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { getSignalQualitySupervisorAdvisory } from './ai/agent-runtime';
import type { AiHubSignalAdvisory } from './ai-hub-signal-supervisor';
import {
  DEFAULT_SIGNAL_QUALITY_POLICY,
  evaluateSignalGuardian,
  evaluateSignalQuality,
  normalizeSignalSymbol,
  validatePostAiRevalidation,
  type PostAiRevalidationResult,
  type SignalQualityInput,
} from './signal-quality-supervisor';

type GateSettings = {
  enabled: boolean;
  shadow_mode: boolean;
  customer_enforcement_enabled: boolean;
  minimum_quality_score: number;
  minimum_risk_reward: string | number;
  maximum_approved_daily: number;
  maximum_consecutive_losses: number;
  reduced_risk_multiplier?: string | number;
  symbol_cooldown_minutes: number;
};

export type AiDecisionStatus = 'APPROVE' | 'WAIT' | 'REJECT' | 'PENDING_AI';

export type AiDecisionTelemetry = {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  latency_ms: number | null;
  provider: string | null;
  provider_type: string | null;
  model: string | null;
  request_id: string | null;
  cached: boolean;
};

export type FinalApprovedSignalEvent = {
  signalId: string;
  signalKey: string;
  scannerType: 'STANDARD' | 'HIGH_RISK';
  symbol: string;
  timeframe: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number | null;
  technicalScore: number;
  aiScore: number | null;
  riskReward: number | null;
  decisionId: string | null;
  approvedAt: string;
};

export type FinalSignalApprovedListener = (event: FinalApprovedSignalEvent) => Promise<void> | void;

const finalSignalApprovedListeners = new Set<FinalSignalApprovedListener>();

/**
 * Registers an async listener invoked only when a fresh signal passes
 * deterministic qualification (90-100, net R:R >= 2.0), AI Hub APPROVE,
 * and post-AI revalidation and is persisted to market_signals.
 */
export function onFinalSignalApproved(listener: FinalSignalApprovedListener): () => void {
  finalSignalApprovedListeners.add(listener);
  return () => {
    finalSignalApprovedListeners.delete(listener);
  };
}

/**
 * Emits a freshly AI-approved final actionable signal to registered listeners
 * (e.g., immediate Demo execution and Square publishing) without failing persistence.
 */
export async function emitFinalSignalApproved(event: FinalApprovedSignalEvent): Promise<void> {
  for (const listener of finalSignalApprovedListeners) {
    try {
      await listener(event);
    } catch (error) {
      console.error(
        '[signal-quality-gate] final signal listener failed:',
        error instanceof Error ? error.message : 'Unknown listener error.',
      );
    }
  }
}

export type QualityGateResult = {
  decisionId: string | null;
  status: 'APPROVE' | 'REJECT' | 'WAIT';
  aiStatus: AiDecisionStatus;
  aiScore: number | null;
  riskFlags: string[];
  deterministicApproved: boolean;
  effectiveApproved: boolean;
  shadowMode: boolean;
  score: number;
  riskReward: number | null;
  reasons: string[];
  postAiRevalidation: PostAiRevalidationResult;
  telemetry: AiDecisionTelemetry;
};

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asBtcRegime(value: unknown): SignalQualityInput['btcRegime'] | null {
  if (value === 'BULLISH' || value === 'BEARISH' || value === 'NEUTRAL' || value === 'UNAVAILABLE') {
    return value;
  }
  return null;
}

/**
 * Extracts optional technical indicator, target, and structure fields from a Standard
 * or High-Risk candidate snapshot without altering explicit caller overrides.
 */
export function extractQualityEnrichment(
  input: Omit<SignalQualityInput, 'approvedToday' | 'consecutiveLosses'> & { inputSnapshot?: unknown },
): Partial<SignalQualityInput> {
  const snap = asRecord(input.inputSnapshot);
  if (!snap) return {};
  const setup = asRecord(snap.setup);
  const indicators = asRecord(snap.indicators);
  const ema = asRecord(snap.ema);
  const context = asRecord(snap.context);
  const sr = asRecord(snap.supportResistance);
  const supertrend = asRecord(snap.supertrend);

  const inferredBtc = input.btcRegime === 'UNAVAILABLE'
    ? (asBtcRegime(context?.btcDirection) ?? asBtcRegime(context?.btcRegime) ?? asBtcRegime(snap.btcRegime) ?? 'UNAVAILABLE')
    : input.btcRegime;

  const inferredSupertrend = input.supertrend === 'UNAVAILABLE'
    ? ((supertrend?.direction === 'BULLISH' || supertrend?.direction === 'BEARISH')
        ? supertrend.direction
        : (context?.supertrend === 'BULLISH' || context?.supertrend === 'BEARISH')
          ? context.supertrend
          : 'UNAVAILABLE')
    : input.supertrend;

  return {
    tp1: input.tp1 ?? asFiniteNumber(setup?.tp1 ?? snap.tp1),
    tp2: input.tp2 ?? asFiniteNumber(setup?.tp2 ?? snap.tp2),
    rsi: input.rsi ?? asFiniteNumber(indicators?.rsi14 ?? context?.rsi),
    macdLine: input.macdLine ?? asFiniteNumber(indicators?.macdLine ?? context?.macdLine),
    macdSignal: input.macdSignal ?? asFiniteNumber(indicators?.macdSignal ?? context?.macdSignal),
    macdHistogram: input.macdHistogram ?? asFiniteNumber(indicators?.macdHistogram ?? context?.macdHistogram),
    adx: input.adx ?? asFiniteNumber(indicators?.adx14 ?? context?.adx),
    vwap: input.vwap ?? asFiniteNumber(indicators?.rollingVwap20 ?? context?.vwap),
    ema9: input.ema9 ?? asFiniteNumber(ema?.ema9 ?? context?.ema9),
    ema20: input.ema20 ?? asFiniteNumber(ema?.ema20 ?? context?.ema20),
    ema50: input.ema50 ?? asFiniteNumber(ema?.ema50),
    ema200: input.ema200 ?? asFiniteNumber(ema?.ema200),
    support: input.support ?? asFiniteNumber(sr?.support),
    resistance: input.resistance ?? asFiniteNumber(sr?.resistance),
    priceChangePercent24h: input.priceChangePercent24h ?? asFiniteNumber(snap.priceChangePercent24h),
    btcRegime: inferredBtc,
    supertrend: inferredSupertrend,
  };
}

export async function resolveFreshBtcRegimeFromSnapshots(
  client: PoolClient,
  timeframe: string,
): Promise<SignalQualityInput['btcRegime']> {
  const reg = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.scanner_candidate_snapshots') IS NOT NULL AS present`,
  );
  if (!reg.rows[0]?.present) return 'UNAVAILABLE';
  const snapRes = await client.query<{ candidate_json: Record<string, unknown> }>(
    `SELECT candidate_json
       FROM public.scanner_candidate_snapshots
      WHERE exchange = 'BINANCE'
        AND symbol = 'BTCUSDT'
        AND scanned_at >= NOW() - INTERVAL '15 minutes'
      ORDER BY CASE WHEN timeframe = $1 THEN 0 ELSE 1 END, scanned_at DESC
      LIMIT 1`,
    [timeframe],
  );
  const candidate = asRecord(snapRes.rows[0]?.candidate_json);
  if (!candidate) return 'UNAVAILABLE';
  const stDir = asRecord(candidate.supertrend)?.direction;
  const emaDir = asRecord(candidate.ema)?.direction;
  if (stDir === 'BULLISH' && emaDir === 'BULLISH') return 'BULLISH';
  if (stDir === 'BEARISH' && emaDir === 'BEARISH') return 'BEARISH';
  if (
    (stDir === 'BULLISH' || stDir === 'BEARISH') &&
    (emaDir === 'BULLISH' || emaDir === 'BEARISH' || emaDir === 'MIXED')
  ) {
    return 'NEUTRAL';
  }
  return 'UNAVAILABLE';
}

async function consecutiveLossState(client: PoolClient, maximumConsecutiveLosses: number) {
  const result = await client.query<{ net_realized_pnl: string; closed_at: Date | string | null }>(
    `SELECT net_realized_pnl::text, closed_at
       FROM public.trade_executions
      WHERE environment='DEMO' AND execution_status='CLOSED' AND net_realized_pnl IS NOT NULL
      ORDER BY closed_at DESC NULLS LAST, id DESC LIMIT 10`,
  );
  let count = 0;
  let lastLossAtMs: number | null = null;
  for (const row of result.rows) {
    if (Number(row.net_realized_pnl) >= 0) break;
    if (count === 0 && row.closed_at !== null && row.closed_at !== undefined) {
      const parsed = new Date(row.closed_at).getTime();
      if (Number.isFinite(parsed)) lastLossAtMs = parsed;
    }
    count += 1;
  }
  let recoveryProbeActive = false;
  if (count >= maximumConsecutiveLosses && lastLossAtMs !== null) {
    const activeProbe = await client.query(
      `SELECT 1 FROM public.trade_executions
        WHERE environment='DEMO'
          AND execution_status IN ('PENDING', 'OPEN', 'PROTECTED')
          AND created_at > $1
        LIMIT 1`,
      [new Date(lastLossAtMs).toISOString()],
    );
    recoveryProbeActive = Boolean(activeProbe.rowCount);
  }
  return { count, lastLossAtMs, recoveryProbeActive };
}

export async function evaluateSharedSignalApproval(
  client: PoolClient,
  input: Omit<SignalQualityInput, 'approvedToday' | 'consecutiveLosses'> & {
    signalKey: string;
    structureReversalConfirmed: boolean | null;
    aiAdvisory?: AiHubSignalAdvisory;
    inputSnapshot?: unknown;
    currentPrice?: number | null;
    entryZoneLow?: number | null;
    entryZoneHigh?: number | null;
  },
): Promise<QualityGateResult> {
  const relation = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.signal_quality_settings') IS NOT NULL
            AND to_regclass('public.signal_quality_decision_events') IS NOT NULL
            AND to_regprocedure('public.normalize_signal_symbol(text)') IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM information_schema.columns
               WHERE table_schema='public' AND table_name='signal_quality_decisions'
                 AND column_name='decision_status'
            )
            AND EXISTS (
              SELECT 1 FROM information_schema.columns
               WHERE table_schema='public' AND table_name='signal_quality_decisions'
                 AND column_name='risk_flags'
            ) AS present`,
  );
  if (!relation.rows[0]?.present) {
    const emptyRevalidation: PostAiRevalidationResult = {
      passed: false,
      checkedAt: new Date(input.evaluatedAtMs).toISOString(),
      reasons: ['QUALITY_SCHEMA_NOT_DEPLOYED'],
      currentPrice: input.currentPrice ?? null,
      ageMs: null,
    };
    return {
      decisionId: null,
      status: 'WAIT',
      aiStatus: 'PENDING_AI',
      aiScore: null,
      riskFlags: ['QUALITY_SCHEMA_NOT_DEPLOYED'],
      deterministicApproved: false,
      effectiveApproved: false,
      shadowMode: false,
      score: input.setupScore ?? 0,
      riskReward: null,
      reasons: ['QUALITY_SCHEMA_NOT_DEPLOYED'],
      postAiRevalidation: emptyRevalidation,
      telemetry: {
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        latency_ms: null,
        provider: null,
        provider_type: null,
        model: null,
        request_id: null,
        cached: false,
      },
    };
  }
  await client.query('SELECT pg_advisory_xact_lock(734221, 1)');
  const settingsResult = await client.query<GateSettings>('SELECT * FROM public.signal_quality_settings WHERE id=1');
  const settings = settingsResult.rows[0];
  if (!settings) {
    const emptyRevalidation: PostAiRevalidationResult = {
      passed: false,
      checkedAt: new Date(input.evaluatedAtMs).toISOString(),
      reasons: ['QUALITY_SETTINGS_NOT_CONFIGURED'],
      currentPrice: input.currentPrice ?? null,
      ageMs: null,
    };
    return {
      decisionId: null,
      status: 'WAIT',
      aiStatus: 'PENDING_AI',
      aiScore: null,
      riskFlags: ['QUALITY_SETTINGS_NOT_CONFIGURED'],
      deterministicApproved: false,
      effectiveApproved: false,
      shadowMode: false,
      score: input.setupScore ?? 0,
      riskReward: null,
      reasons: ['QUALITY_SETTINGS_NOT_CONFIGURED'],
      postAiRevalidation: emptyRevalidation,
      telemetry: {
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        latency_ms: null,
        provider: null,
        provider_type: null,
        model: null,
        request_id: null,
        cached: false,
      },
    };
  }
  const normalizedSymbol = normalizeSignalSymbol(input.symbol);
  const activeSignal = normalizedSymbol
    ? await client.query<{ id: string; side: 'LONG' | 'SHORT' }>(
        `SELECT id::text, side
           FROM public.market_signals
          WHERE public.normalize_signal_symbol(symbol) = $1
            AND signal_key <> $2
            AND status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')
          ORDER BY generated_at DESC, id DESC
          LIMIT 1`,
        [normalizedSymbol, input.signalKey],
      )
    : { rows: [] };
  const lastClosedSignal = normalizedSymbol
    ? await client.query<{ id: string; side: 'LONG' | 'SHORT'; closed_at: Date | string | null }>(
        `SELECT id::text, side, closed_at
           FROM public.market_signals
          WHERE public.normalize_signal_symbol(symbol) = $1
            AND signal_key <> $2
            AND status NOT IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')
          ORDER BY COALESCE(closed_at, generated_at) DESC, id DESC
          LIMIT 1`,
        [normalizedSymbol, input.signalKey],
      )
    : { rows: [] };
  const closed = lastClosedSignal.rows[0];
  const closedAtMs = closed?.closed_at == null ? null : new Date(closed.closed_at).getTime();
  const guardian = evaluateSignalGuardian({
    symbol: input.symbol,
    side: input.side,
    evaluatedAtMs: input.evaluatedAtMs,
    generatedAtMs: input.generatedAtMs,
    cooldownMinutes: settings.symbol_cooldown_minutes,
    structureReversalConfirmed: input.structureReversalConfirmed,
    activeSignal: activeSignal.rows[0] ?? null,
    lastClosedSignal: closed
      ? { id: closed.id, side: closed.side, closedAtMs }
      : null,
  });
  const counts = settings.enabled
    ? await client.query<{ approved: number }>(
        `SELECT COUNT(*)::int AS approved
           FROM public.signal_quality_decisions d
          WHERE d.deterministic_approved = TRUE
            AND d.created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
            AND d.signal_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM public.trade_executions e
               WHERE e.signal_id = d.signal_id
                 AND e.environment = 'DEMO'
                 AND e.execution_status IN ('PENDING', 'OPEN', 'PROTECTED', 'CLOSED')
            )`,
      )
    : { rows: [{ approved: 0 }] };
  const duplicateResult = await client.query(
    `SELECT 1 FROM public.market_signals WHERE signal_key = $1
     UNION ALL
     SELECT 1 FROM public.signal_quality_decisions
      WHERE signal_key = $1
        AND (signal_id IS NOT NULL OR deterministic_approved = TRUE)
     LIMIT 1`,
    [input.signalKey],
  );
  const duplicateSignal = input.duplicate || Boolean(duplicateResult.rowCount);
  const enriched = extractQualityEnrichment(input);
  const resolvedBtcRegime = (enriched.btcRegime ?? input.btcRegime) === 'UNAVAILABLE'
    ? await resolveFreshBtcRegimeFromSnapshots(client, input.timeframe)
    : (enriched.btcRegime ?? input.btcRegime);
  const lossState = settings.enabled
    ? await consecutiveLossState(client, settings.maximum_consecutive_losses)
    : { count: 0, lastLossAtMs: null, recoveryProbeActive: false };
  const parsedReducedRisk = Number(settings.reduced_risk_multiplier);
  const reducedRiskMultiplier = Number.isFinite(parsedReducedRisk) && parsedReducedRisk > 0 && parsedReducedRisk <= 1
    ? parsedReducedRisk
    : DEFAULT_SIGNAL_QUALITY_POLICY.reducedRiskMultiplier;
  const qualityDecision = evaluateSignalQuality({
    ...input,
    ...enriched,
    btcRegime: resolvedBtcRegime,
    duplicate: duplicateSignal,
    approvedToday: counts.rows[0]?.approved ?? 0,
    consecutiveLosses: lossState.count,
    lastLossAtMs: lossState.lastLossAtMs,
    recoveryProbeActive: lossState.recoveryProbeActive,
  }, settings.enabled ? {
    ...DEFAULT_SIGNAL_QUALITY_POLICY,
    minimumScore: Math.max(DEFAULT_SIGNAL_QUALITY_POLICY.minimumScore, settings.minimum_quality_score),
    minimumRiskReward: Math.max(DEFAULT_SIGNAL_QUALITY_POLICY.minimumRiskReward, Number(settings.minimum_risk_reward)),
    maximumApprovedDaily: settings.maximum_approved_daily,
    maximumConsecutiveLosses: settings.maximum_consecutive_losses,
    reducedRiskMultiplier,
  } : DEFAULT_SIGNAL_QUALITY_POLICY);

  const snapRecord = asRecord(input.inputSnapshot);
  const resolvedCurrentPrice = input.currentPrice !== undefined
    ? input.currentPrice
    : asFiniteNumber(snapRecord?.price ?? snapRecord?.lastPrice);

  const postAiRevalidation = validatePostAiRevalidation({
    timeframe: input.timeframe,
    side: input.side,
    generatedAtMs: input.generatedAtMs,
    revalidatedAtMs: input.evaluatedAtMs,
    entryPrice: input.entryPrice,
    currentPrice: resolvedCurrentPrice,
    stopLoss: input.stopLoss,
    tp1: enriched.tp1 ?? input.tp1,
    atr: input.atr,
    entryZoneLow: input.entryZoneLow,
    entryZoneHigh: input.entryZoneHigh,
    guardianAllowed: guardian.allowed,
    duplicateSignal,
  });

  const rawAdvisory = guardian.allowed
    ? input.aiAdvisory ?? await getSignalQualitySupervisorAdvisory(client)
    : { status: 'SKIPPED', reason: 'DETERMINISTIC_GUARDIAN_REJECTION' };

  const deterministicApproved = guardian.allowed && !duplicateSignal && qualityDecision.approved;
  const shadowMode = !settings.enabled || settings.shadow_mode || !settings.customer_enforcement_enabled;

  let aiStatus: AiDecisionStatus = 'PENDING_AI';
  let aiScore: number | null = null;
  let aiReason = 'AI_VERIFICATION_REQUIRED';
  let aiApproved = false;
  const aiReasons: string[] = [];
  let telemetry: AiDecisionTelemetry = {
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    latency_ms: null,
    provider: null,
    provider_type: null,
    model: null,
    request_id: null,
    cached: false,
  };

  const advisoryObj = asRecord(rawAdvisory);
  if (advisoryObj?.source === 'AI_HUB') {
    const decision = advisoryObj.decision;
    aiScore = asFiniteNumber(advisoryObj.quality_score);
    const inputTokens = asFiniteNumber(advisoryObj.input_tokens);
    const outputTokens = asFiniteNumber(advisoryObj.output_tokens);
    const totalTokens = asFiniteNumber(advisoryObj.total_tokens) ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
    telemetry = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      latency_ms: asFiniteNumber(advisoryObj.latency_ms),
      provider: typeof advisoryObj.provider === 'string' ? advisoryObj.provider : null,
      provider_type: typeof advisoryObj.provider_type === 'string' ? advisoryObj.provider_type : null,
      model: typeof advisoryObj.model === 'string' ? advisoryObj.model : null,
      request_id: typeof advisoryObj.request_id === 'string' ? advisoryObj.request_id : null,
      cached: advisoryObj.cached === true,
    };

    if (decision === 'APPROVE') {
      if (!deterministicApproved) {
        aiStatus = 'REJECT';
        aiReason = qualityDecision.reasons[0] ?? guardian.reasons[0] ?? 'TECHNICAL_PREFILTER_REJECTED';
        aiReasons.push('TECHNICAL_PREFILTER_REJECTED');
      } else if (!postAiRevalidation.passed) {
        const priceInvalid = postAiRevalidation.reasons.some((r) =>
          r.includes('PRICE') || r.includes('STOP') || r.includes('TP1'));
        aiStatus = priceInvalid ? 'REJECT' : 'WAIT';
        aiReason = postAiRevalidation.reasons[0] ?? 'POST_AI_REVALIDATION_FAILED';
        aiReasons.push(...postAiRevalidation.reasons);
      } else {
        aiStatus = 'APPROVE';
        aiReason = 'AI_APPROVED';
        aiApproved = true;
      }
    } else if (decision === 'REJECT') {
      aiStatus = 'REJECT';
      aiReason = 'AI_HUB_REJECT';
      aiReasons.push('AI_HUB_REJECT');
    } else {
      aiStatus = 'WAIT';
      aiReason = 'AI_HUB_WAIT';
      aiReasons.push('AI_HUB_WAIT');
    }
  } else if (advisoryObj?.source === 'AI_HUB_GATE') {
    aiStatus = 'WAIT';
    aiReason = typeof advisoryObj.reason === 'string' ? advisoryObj.reason : 'AI_HUB_GATE_WAIT';
    telemetry.latency_ms = asFiniteNumber(advisoryObj.latency_ms);
    aiReasons.push(aiReason);
  } else {
    aiStatus = !guardian.allowed
      ? 'REJECT'
      : !qualityDecision.approved && qualityDecision.evidenceComplete
        ? 'REJECT'
        : 'PENDING_AI';
    aiReason = typeof advisoryObj?.reason === 'string'
      ? advisoryObj.reason
      : !guardian.allowed
        ? 'DETERMINISTIC_GUARDIAN_REJECTION'
        : !qualityDecision.approved
          ? 'TECHNICAL_PREFILTER_REJECTED'
          : 'AI_VERIFICATION_REQUIRED';
    if (deterministicApproved) {
      aiReasons.push('AI_VERIFICATION_REQUIRED');
    }
  }

  const reasons = [...new Set([...qualityDecision.reasons, ...guardian.reasons, ...aiReasons])];
  const effectiveApproved = deterministicApproved && aiApproved && postAiRevalidation.passed;
  const status: 'APPROVE' | 'REJECT' | 'WAIT' = effectiveApproved
    ? 'APPROVE'
    : duplicateSignal || !guardian.allowed || (qualityDecision.evidenceComplete && !qualityDecision.approved) || aiStatus === 'REJECT'
      ? 'REJECT'
      : 'WAIT';
  const riskFlags = reasons;
  const guardianEvidence = {
    normalizedSymbol: guardian.normalizedSymbol,
    cooldownMinutes: settings.symbol_cooldown_minutes,
    activeSignal: activeSignal.rows[0] ?? null,
    lastClosedSignal: closed
      ? {
          id: closed.id,
          side: closed.side,
          closedAt: closedAtMs === null || !Number.isFinite(closedAtMs)
            ? null
            : new Date(closedAtMs).toISOString(),
        }
      : null,
    structureReversalConfirmed: input.structureReversalConfirmed,
  };
  const inputSnapshot = JSON.stringify({
    candidate: input.inputSnapshot ?? {},
    guardian: guardianEvidence,
    post_ai_revalidation: postAiRevalidation,
  });
  const persistedAdvisory = {
    ...(advisoryObj ?? {}),
    status: aiStatus,
    reason: aiReason,
    technical_score: qualityDecision.score,
    ai_score: aiScore,
    input_tokens: telemetry.input_tokens,
    output_tokens: telemetry.output_tokens,
    total_tokens: telemetry.total_tokens,
    latency_ms: telemetry.latency_ms,
    provider: telemetry.provider,
    provider_type: telemetry.provider_type,
    model: telemetry.model,
    request_id: telemetry.request_id,
    cached: telemetry.cached,
    post_ai_revalidation: postAiRevalidation,
  };
  const saved = await client.query<{ id: string }>(
    `INSERT INTO public.signal_quality_decisions (
       signal_key, scanner_type, symbol, side, timeframe, quality_score, risk_reward,
       deterministic_approved, effective_approved, shadow_mode, decision_status, risk_flags,
       reasons, components, ai_advisory, input_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb)
     ON CONFLICT (signal_key) DO UPDATE SET
       quality_score=EXCLUDED.quality_score, risk_reward=EXCLUDED.risk_reward,
       deterministic_approved=EXCLUDED.deterministic_approved,
       effective_approved=EXCLUDED.effective_approved, shadow_mode=EXCLUDED.shadow_mode,
       decision_status=EXCLUDED.decision_status, risk_flags=EXCLUDED.risk_flags,
       reasons=EXCLUDED.reasons, components=EXCLUDED.components, ai_advisory=EXCLUDED.ai_advisory,
       input_snapshot=EXCLUDED.input_snapshot
     WHERE public.signal_quality_decisions.signal_id IS NULL
       AND public.signal_quality_decisions.deterministic_approved = FALSE
     RETURNING id::text`,
    [input.signalKey, input.scannerType, input.symbol, input.side, input.timeframe, qualityDecision.score,
      qualityDecision.riskReward, deterministicApproved, effectiveApproved, shadowMode, status,
      JSON.stringify(riskFlags), JSON.stringify(reasons),
      JSON.stringify({ ...qualityDecision.components, symbolGuardian: guardian.allowed ? 1 : 0 }),
      JSON.stringify(persistedAdvisory), inputSnapshot],
  );
  let savedId = saved.rows[0]?.id;
  if (!savedId) {
    const existing = await client.query<{ id: string }>(
      `SELECT id::text FROM public.signal_quality_decisions WHERE signal_key = $1 LIMIT 1`,
      [input.signalKey],
    );
    savedId = existing.rows[0]?.id;
  }
  if (!savedId) throw new Error('Signal quality decision could not be persisted.');
  const eventKey = createHash('sha256').update(JSON.stringify({
    signalKey: input.signalKey,
    deterministicApproved,
    effectiveApproved,
    shadowMode,
    status,
    riskFlags,
    reasons,
    guardianEvidence,
  })).digest('hex');
  await client.query(
    `INSERT INTO public.signal_quality_decision_events (
       event_key, decision_id, signal_key, normalized_symbol, scanner_type, symbol, side,
       deterministic_approved, effective_approved, shadow_mode, reasons, evidence_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb)
     ON CONFLICT (event_key) DO NOTHING`,
    [eventKey, savedId, input.signalKey, guardian.normalizedSymbol, input.scannerType, input.symbol,
      input.side, deterministicApproved, effectiveApproved, shadowMode, JSON.stringify(reasons), inputSnapshot],
  );
  return {
    decisionId: savedId,
    status,
    aiStatus,
    aiScore,
    riskFlags,
    deterministicApproved,
    effectiveApproved,
    shadowMode,
    score: qualityDecision.score,
    riskReward: qualityDecision.riskReward,
    reasons,
    postAiRevalidation,
    telemetry,
  };
}

export async function attachSignalToQualityDecision(
  client: PoolClient,
  decisionId: string | null,
  signalId: string,
) {
  if (!decisionId) return;
  await client.query('UPDATE public.signal_quality_decisions SET signal_id=$2 WHERE id=$1', [decisionId, signalId]);
}
