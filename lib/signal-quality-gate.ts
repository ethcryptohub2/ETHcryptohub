import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { getSignalQualitySupervisorAdvisory } from './ai/agent-runtime';
import type { AiHubSignalAdvisory } from './ai-hub-signal-supervisor';
import {
  DEFAULT_SIGNAL_QUALITY_POLICY,
  evaluateSignalGuardian,
  evaluateSignalQuality,
  normalizeSignalSymbol,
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

export type QualityGateResult = {
  decisionId: string | null;
  status: 'APPROVE' | 'REJECT' | 'WAIT';
  riskFlags: string[];
  deterministicApproved: boolean;
  effectiveApproved: boolean;
  shadowMode: boolean;
  score: number;
  riskReward: number | null;
  reasons: string[];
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
    return { decisionId: null, status: 'WAIT', riskFlags: ['QUALITY_SCHEMA_NOT_DEPLOYED'], deterministicApproved: false, effectiveApproved: false, shadowMode: false, score: input.setupScore ?? 0, riskReward: null, reasons: ['QUALITY_SCHEMA_NOT_DEPLOYED'] };
  }
  await client.query('SELECT pg_advisory_xact_lock(734221, 1)');
  const settingsResult = await client.query<GateSettings>('SELECT * FROM public.signal_quality_settings WHERE id=1');
  const settings = settingsResult.rows[0];
  if (!settings) {
    return { decisionId: null, status: 'WAIT', riskFlags: ['QUALITY_SETTINGS_NOT_CONFIGURED'], deterministicApproved: false, effectiveApproved: false, shadowMode: false, score: input.setupScore ?? 0, riskReward: null, reasons: ['QUALITY_SETTINGS_NOT_CONFIGURED'] };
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
    minimumScore: settings.minimum_quality_score,
    minimumRiskReward: Number(settings.minimum_risk_reward),
    maximumApprovedDaily: settings.maximum_approved_daily,
    maximumConsecutiveLosses: settings.maximum_consecutive_losses,
    reducedRiskMultiplier,
  } : DEFAULT_SIGNAL_QUALITY_POLICY);
  const reasons = [...new Set([...qualityDecision.reasons, ...guardian.reasons])];
  const deterministicApproved = guardian.allowed && !duplicateSignal &&
    (!settings.enabled || qualityDecision.approved);
  const status = duplicateSignal || !guardian.allowed
    ? 'REJECT'
    : !qualityDecision.evidenceComplete
      ? 'WAIT'
      : !settings.enabled
        ? 'WAIT'
        : qualityDecision.status;
  const riskFlags = reasons;
  const shadowMode = !settings.enabled || settings.shadow_mode || !settings.customer_enforcement_enabled;
  const evidenceAllowsAdmission = qualityDecision.evidenceComplete;
  const effectiveApproved = guardian.allowed && !duplicateSignal && evidenceAllowsAdmission &&
    (shadowMode || qualityDecision.approved);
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
  const inputSnapshot = JSON.stringify({ candidate: input.inputSnapshot ?? {}, guardian: guardianEvidence });
  const advisory = guardian.allowed
    ? input.aiAdvisory ?? await getSignalQualitySupervisorAdvisory(client)
    : { status: 'SKIPPED', reason: 'DETERMINISTIC_GUARDIAN_REJECTION' };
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
      JSON.stringify(advisory), inputSnapshot],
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
    riskFlags,
    deterministicApproved,
    effectiveApproved,
    shadowMode,
    score: qualityDecision.score,
    riskReward: qualityDecision.riskReward,
    reasons,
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
