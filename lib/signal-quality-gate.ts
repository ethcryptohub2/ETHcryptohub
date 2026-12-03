import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { getSignalQualitySupervisorAdvisory } from './ai/agent-runtime';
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
  symbol_cooldown_minutes: number;
};

export type QualityGateResult = {
  decisionId: string | null;
  deterministicApproved: boolean;
  effectiveApproved: boolean;
  shadowMode: boolean;
  score: number;
  riskReward: number | null;
  reasons: string[];
};

async function consecutiveLosses(client: PoolClient) {
  const result = await client.query<{ net_realized_pnl: string }>(
    `SELECT net_realized_pnl::text
       FROM public.trade_executions
      WHERE environment='DEMO' AND execution_status='CLOSED' AND net_realized_pnl IS NOT NULL
      ORDER BY closed_at DESC NULLS LAST, id DESC LIMIT 10`,
  );
  let count = 0;
  for (const row of result.rows) {
    if (Number(row.net_realized_pnl) >= 0) break;
    count += 1;
  }
  return count;
}

export async function evaluateSharedSignalApproval(
  client: PoolClient,
  input: Omit<SignalQualityInput, 'approvedToday' | 'consecutiveLosses'> & {
    signalKey: string;
    structureReversalConfirmed: boolean | null;
    inputSnapshot?: unknown;
  },
): Promise<QualityGateResult> {
  const relation = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.signal_quality_settings') IS NOT NULL
            AND to_regclass('public.signal_quality_decision_events') IS NOT NULL
            AND to_regprocedure('public.normalize_signal_symbol(text)') IS NOT NULL AS present`,
  );
  if (!relation.rows[0]?.present) {
    return { decisionId: null, deterministicApproved: false, effectiveApproved: false, shadowMode: false, score: input.setupScore ?? 0, riskReward: null, reasons: ['QUALITY_SCHEMA_NOT_DEPLOYED'] };
  }
  await client.query('SELECT pg_advisory_xact_lock(734221, 1)');
  const settingsResult = await client.query<GateSettings>('SELECT * FROM public.signal_quality_settings WHERE id=1');
  const settings = settingsResult.rows[0];
  if (!settings) {
    return { decisionId: null, deterministicApproved: false, effectiveApproved: false, shadowMode: false, score: input.setupScore ?? 0, riskReward: null, reasons: ['QUALITY_SETTINGS_NOT_CONFIGURED'] };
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
        `SELECT COUNT(*)::int AS approved FROM public.signal_quality_decisions
          WHERE deterministic_approved=TRUE AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      )
    : { rows: [{ approved: 0 }] };
  const duplicateResult = await client.query(
    'SELECT 1 FROM public.market_signals WHERE signal_key = $1 UNION ALL SELECT 1 FROM public.signal_quality_decisions WHERE signal_key = $1 LIMIT 1',
    [input.signalKey],
  );
  const duplicateSignal = input.duplicate || Boolean(duplicateResult.rowCount);
  const qualityDecision = settings.enabled
    ? evaluateSignalQuality({
        ...input,
        duplicate: duplicateSignal,
        approvedToday: counts.rows[0]?.approved ?? 0,
        consecutiveLosses: await consecutiveLosses(client),
      }, {
        ...DEFAULT_SIGNAL_QUALITY_POLICY,
        minimumScore: settings.minimum_quality_score,
        minimumRiskReward: Number(settings.minimum_risk_reward),
        maximumApprovedDaily: settings.maximum_approved_daily,
        maximumConsecutiveLosses: settings.maximum_consecutive_losses,
      })
    : {
        approved: true,
        score: Math.round(input.setupScore ?? 0),
        riskReward: null,
        reasons: duplicateSignal ? ['DUPLICATE_SIGNAL'] : [],
        components: {},
      };
  const reasons = [...new Set([...qualityDecision.reasons, ...guardian.reasons])];
  const deterministicApproved = guardian.allowed && !duplicateSignal && qualityDecision.approved;
  const shadowMode = !settings.enabled || settings.shadow_mode || !settings.customer_enforcement_enabled;
  const effectiveApproved = guardian.allowed && !duplicateSignal && (shadowMode || qualityDecision.approved);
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
    ? await getSignalQualitySupervisorAdvisory(client)
    : { status: 'SKIPPED', reason: 'DETERMINISTIC_GUARDIAN_REJECTION' };
  const saved = await client.query<{ id: string }>(
    `INSERT INTO public.signal_quality_decisions (
       signal_key, scanner_type, symbol, side, timeframe, quality_score, risk_reward,
       deterministic_approved, effective_approved, shadow_mode, reasons, components, ai_advisory, input_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb)
     ON CONFLICT (signal_key) DO UPDATE SET
       quality_score=EXCLUDED.quality_score, risk_reward=EXCLUDED.risk_reward,
       deterministic_approved=EXCLUDED.deterministic_approved,
       effective_approved=EXCLUDED.effective_approved, shadow_mode=EXCLUDED.shadow_mode,
        reasons=EXCLUDED.reasons, components=EXCLUDED.components, ai_advisory=EXCLUDED.ai_advisory,
        input_snapshot=EXCLUDED.input_snapshot
     RETURNING id::text`,
    [input.signalKey, input.scannerType, input.symbol, input.side, input.timeframe, qualityDecision.score,
      qualityDecision.riskReward, deterministicApproved, effectiveApproved, shadowMode,
      JSON.stringify(reasons), JSON.stringify({ ...qualityDecision.components, symbolGuardian: guardian.allowed ? 1 : 0 }),
      JSON.stringify(advisory), inputSnapshot],
  );
  const savedId = saved.rows[0]?.id;
  if (!savedId) throw new Error('Signal quality decision could not be persisted.');
  const eventKey = createHash('sha256').update(JSON.stringify({
     signalKey: input.signalKey,
     deterministicApproved,
     effectiveApproved,
     shadowMode,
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
