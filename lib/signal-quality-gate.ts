import type { PoolClient } from 'pg';
import { getSignalQualitySupervisorAdvisory } from './ai/agent-runtime';
import { DEFAULT_SIGNAL_QUALITY_POLICY, evaluateSignalQuality, type SignalQualityInput } from './signal-quality-supervisor';

type GateSettings = {
  enabled: boolean;
  shadow_mode: boolean;
  customer_enforcement_enabled: boolean;
  minimum_quality_score: number;
  minimum_risk_reward: string | number;
  maximum_approved_daily: number;
  maximum_consecutive_losses: number;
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
  input: Omit<SignalQualityInput, 'approvedToday' | 'consecutiveLosses'> & { signalKey: string; inputSnapshot?: unknown },
): Promise<QualityGateResult> {
  const relation = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.signal_quality_settings') IS NOT NULL AS present`,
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
  if (!settings?.enabled) {
    return { decisionId: null, deterministicApproved: true, effectiveApproved: true, shadowMode: true, score: input.setupScore ?? 0, riskReward: null, reasons: ['QUALITY_SUPERVISOR_DISABLED'] };
  }
  const counts = await client.query<{ approved: number }>(
    `SELECT COUNT(*)::int AS approved FROM public.signal_quality_decisions
      WHERE deterministic_approved=TRUE AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
  );
  const duplicate = await client.query('SELECT 1 FROM public.market_signals WHERE signal_key=$1', [input.signalKey]);
  const decision = evaluateSignalQuality({
    ...input,
    duplicate: input.duplicate || Boolean(duplicate.rowCount),
    approvedToday: counts.rows[0]?.approved ?? 0,
    consecutiveLosses: await consecutiveLosses(client),
  }, {
    ...DEFAULT_SIGNAL_QUALITY_POLICY,
    minimumScore: settings.minimum_quality_score,
    minimumRiskReward: Number(settings.minimum_risk_reward),
    maximumApprovedDaily: settings.maximum_approved_daily,
    maximumConsecutiveLosses: settings.maximum_consecutive_losses,
  });
  const shadowMode = settings.shadow_mode || !settings.customer_enforcement_enabled;
  const effectiveApproved = shadowMode || decision.approved;
  const advisory = await getSignalQualitySupervisorAdvisory(client);
  const saved = await client.query<{ id: string }>(
    `INSERT INTO public.signal_quality_decisions (
       signal_key, scanner_type, symbol, side, timeframe, quality_score, risk_reward,
       deterministic_approved, effective_approved, shadow_mode, reasons, components, ai_advisory, input_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb)
     ON CONFLICT (signal_key) DO UPDATE SET
       quality_score=EXCLUDED.quality_score, risk_reward=EXCLUDED.risk_reward,
       deterministic_approved=EXCLUDED.deterministic_approved,
       effective_approved=EXCLUDED.effective_approved, shadow_mode=EXCLUDED.shadow_mode,
       reasons=EXCLUDED.reasons, components=EXCLUDED.components, ai_advisory=EXCLUDED.ai_advisory
     RETURNING id::text`,
    [input.signalKey, input.scannerType, input.symbol, input.side, input.timeframe, decision.score,
      decision.riskReward, decision.approved, effectiveApproved, shadowMode,
      JSON.stringify(decision.reasons), JSON.stringify(decision.components),
      JSON.stringify(advisory),
      JSON.stringify(input.inputSnapshot ?? {})],
  );
  return {
    decisionId: saved.rows[0]?.id ?? null,
    deterministicApproved: decision.approved,
    effectiveApproved,
    shadowMode,
    score: decision.score,
    riskReward: decision.riskReward,
    reasons: decision.reasons,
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
