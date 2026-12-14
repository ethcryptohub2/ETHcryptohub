import * as db from '../db';
const query = db.authQuery ?? db.query;
import { isAiHubSignalSupervisorRequested } from '../ai-hub-signal-supervisor';
import {
  computeSignalExecutionCosts,
  DEFAULT_SIGNAL_QUALITY_POLICY,
} from '../signal-quality-supervisor';
import type {
  SquareEventType,
  SquareSignalPayload,
  SquareSignalTechnicalIndicators,
} from './types';

export type SignalAiVerdict = 'APPROVE' | 'REJECT' | 'WAIT' | 'UNVERIFIED' | 'SKIPPED';
export type SignalDecisionStatus = 'APPROVE' | 'REJECT' | 'WAIT';

export interface PersistedMarketSignalRow {
  id?: string;
  signal_key?: string | null;
  scanner_type?: string | null;
  symbol?: string | null;
  side?: string | null;
  timeframe?: string | null;
  status: string;
  entry_status?: string | null;
  generated_at?: string | null;
  expires_at: string | null;
  entry_price?: string | number | null;
  initial_stop?: string | number | null;
  tp1?: string | number | null;
  tp2?: string | number | null;
  tp3?: string | number | null;
  setup_score?: number | null;
  quality_decision_id?: string | null;
  quality_score?: number | null;
  quality_approved?: boolean | null;
}

export interface PersistedQualityDecisionRow {
  id?: string;
  signal_key?: string | null;
  quality_score: number | string | null;
  risk_reward: number | string | null;
  deterministic_approved: boolean;
  effective_approved?: boolean;
  shadow_mode?: boolean;
  decision_status: string | null;
  ai_verdict?: string | null;
  risk_flags?: unknown;
  reasons?: unknown;
  components?: unknown;
  ai_advisory?: unknown;
  input_snapshot?: unknown;
  created_at?: string | null;
}

export interface SourceSignalEventRow {
  event_type?: string | null;
  event_price?: string | number | null;
  metadata?: unknown;
}

export interface SignalEligibilityInput {
  eventType: SquareEventType;
  payload: SquareSignalPayload;
  nowMs?: number;
  maximumSignalAgeSeconds: number;
  aiAssistedPublishingEnabled: boolean;
  signal: PersistedMarketSignalRow | null;
  decision: PersistedQualityDecisionRow | null;
  policy?: {
    minimumQualityScore?: number | null;
    minimumRiskReward?: number | null;
  };
  sourceEvent?: SourceSignalEventRow | null;
  requirePersistedExchangeEvidence?: boolean;
  alreadyPublishedDuplicate?: boolean;
  researchSnapshot?: {
    indicator_snapshot?: unknown;
    volume_snapshot?: unknown;
    market_structure_snapshot?: unknown;
  } | null;
  allowFixtureInDryRun?: boolean;
}

export interface SignalEligibilityResult {
  eligible: boolean;
  nextStatus?: 'STALE' | 'CANCELLED';
  reasons: string[];
  summaryReason: string;
  qualityScore: number | null;
  riskReward: number | null;
  decisionStatus: SignalDecisionStatus | null;
  deterministicApproved: boolean;
  aiAssistedRequired: boolean;
  aiVerdict: SignalAiVerdict | null;
  exchangeEvidenceSource: string | null;
  triggerPrice: number | string | null;
  technicalSummary: string | null;
  technicalIndicators: SquareSignalTechnicalIndicators | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asPositiveNumber(value: unknown): number | null {
  const num = asFiniteNumber(value);
  return num !== null && num > 0 ? num : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function normalizeVerdict(raw: unknown): SignalAiVerdict | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'APPROVE' || upper === 'REJECT' || upper === 'WAIT' || upper === 'UNVERIFIED' || upper === 'SKIPPED') {
    return upper;
  }
  return null;
}

function normalizeDecisionStatus(raw: unknown): SignalDecisionStatus | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'APPROVE' || upper === 'REJECT' || upper === 'WAIT') {
    return upper;
  }
  return null;
}

/**
 * Extracts the normalized AI verdict from `signal_quality_decisions.ai_advisory`
 * (or an explicit `ai_verdict` column if present).
 */
export function extractAiVerdictFromDecision(
  decision: Pick<PersistedQualityDecisionRow, 'ai_advisory' | 'ai_verdict'> | null | undefined,
): SignalAiVerdict | null {
  if (!decision) return null;
  const direct = normalizeVerdict(decision.ai_verdict);
  if (direct) return direct;

  const advisory = asRecord(decision.ai_advisory);
  if (!advisory) return null;

  const explicit = normalizeVerdict(advisory.ai_verdict) ?? normalizeVerdict(advisory.verdict);
  if (explicit) return explicit;

  if (advisory.source === 'AI_HUB') {
    return normalizeVerdict(advisory.decision) ?? 'UNVERIFIED';
  }
  if (advisory.source === 'AI_HUB_GATE') {
    return normalizeVerdict(advisory.status) ?? 'WAIT';
  }
  if (advisory.status === 'ADVISORY_ATTACHED') {
    const assessment = asRecord(advisory.assessment);
    return normalizeVerdict(assessment?.verdict)
      ?? normalizeVerdict(assessment?.decision)
      ?? 'UNVERIFIED';
  }
  return normalizeVerdict(advisory.status);
}

function extractTechnicalIndicators(
  decision: PersistedQualityDecisionRow | null,
  researchSnapshot?: SignalEligibilityInput['researchSnapshot'],
): SquareSignalTechnicalIndicators | null {
  const inputSnap = asRecord(decision?.input_snapshot);
  const candidate = asRecord(inputSnap?.candidate) ?? asRecord(researchSnapshot?.indicator_snapshot);
  const volumeSnap = asRecord(researchSnapshot?.volume_snapshot);
  const structureSnap = asRecord(researchSnapshot?.market_structure_snapshot);
  if (!candidate && !volumeSnap && !structureSnap) return null;

  const indicators = asRecord(candidate?.indicators);
  const ema = asRecord(candidate?.ema);
  const context = asRecord(candidate?.context);
  const sr = asRecord(candidate?.supportResistance);
  const supertrend = asRecord(candidate?.supertrend);

  const rsi = asFiniteNumber(indicators?.rsi14 ?? candidate?.rsi ?? context?.rsi);
  const adx = asFiniteNumber(indicators?.adx14 ?? candidate?.adx ?? context?.adx);
  const vwap = asPositiveNumber(indicators?.rollingVwap20 ?? candidate?.vwap ?? context?.vwap);
  const supertrendDir = typeof supertrend?.direction === 'string'
    ? supertrend.direction
    : typeof candidate?.supertrend === 'string'
      ? candidate.supertrend
      : typeof context?.supertrend === 'string'
        ? context.supertrend
        : null;
  const emaDir = typeof ema?.direction === 'string'
    ? ema.direction
    : typeof candidate?.emaDirection === 'string'
      ? candidate.emaDirection
      : null;
  const btcRegime = typeof context?.btcDirection === 'string'
    ? context.btcDirection
    : typeof context?.btcRegime === 'string'
      ? context.btcRegime
      : typeof candidate?.btcRegime === 'string'
        ? candidate.btcRegime
        : null;
  const support = asPositiveNumber(sr?.support ?? structureSnap?.support ?? candidate?.support);
  const resistance = asPositiveNumber(sr?.resistance ?? structureSnap?.resistance ?? candidate?.resistance);
  const relativeVolume = asFiniteNumber(candidate?.relativeVolume ?? context?.relativeVolume ?? volumeSnap?.relativeVolume);
  const quoteVolume24h = asPositiveNumber(candidate?.quoteVolume24h ?? context?.quoteVolume24h ?? volumeSnap?.quoteVolume24h);

  const result: SquareSignalTechnicalIndicators = {
    ...(rsi !== null ? { rsi } : {}),
    ...(adx !== null ? { adx } : {}),
    ...(supertrendDir ? { supertrend: supertrendDir } : {}),
    ...(emaDir ? { emaDirection: emaDir } : {}),
    ...(btcRegime ? { btcRegime } : {}),
    ...(vwap !== null ? { vwap } : {}),
    ...(support !== null ? { support } : {}),
    ...(resistance !== null ? { resistance } : {}),
    ...(relativeVolume !== null ? { relativeVolume } : {}),
    ...(quoteVolume24h !== null ? { quoteVolume24h } : {}),
  };
  return Object.keys(result).length > 0 ? result : null;
}

function buildTechnicalSummary(
  indicators: SquareSignalTechnicalIndicators | null,
  decision: PersistedQualityDecisionRow | null,
): string | null {
  const parts: string[] = [];
  if (indicators?.supertrend && indicators.supertrend !== 'UNAVAILABLE') {
    parts.push(`SuperTrend ${indicators.supertrend}`);
  }
  if (indicators?.emaDirection && indicators.emaDirection !== 'UNAVAILABLE') {
    parts.push(`EMA ${indicators.emaDirection}`);
  }
  if (indicators?.rsi !== null && indicators?.rsi !== undefined) {
    parts.push(`RSI(14) ${indicators.rsi.toFixed(1)}`);
  }
  if (indicators?.adx !== null && indicators?.adx !== undefined) {
    parts.push(`ADX(14) ${indicators.adx.toFixed(1)}`);
  }
  if (indicators?.relativeVolume !== null && indicators?.relativeVolume !== undefined) {
    parts.push(`RVol ${indicators.relativeVolume.toFixed(2)}x`);
  }
  if (indicators?.btcRegime && indicators.btcRegime !== 'UNAVAILABLE') {
    parts.push(`BTC ${indicators.btcRegime}`);
  }
  if (parts.length > 0) return parts.join(' | ');

  const advisory = asRecord(decision?.ai_advisory);
  const evidence = asStringArray(advisory?.evidence);
  if (evidence.length > 0) {
    return evidence.slice(0, 2).join(' | ').slice(0, 240);
  }
  return null;
}

/**
 * Computes conservative net execution-cost-adjusted risk/reward from persisted levels.
 */
export function computeVerifiedNetRiskReward(params: {
  side: 'LONG' | 'SHORT';
  scannerType: 'STANDARD' | 'HIGH_RISK';
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  quoteVolume24h?: number | null;
}): { validGeometry: boolean; netRiskReward: number | null; grossRiskReward: number | null } {
  const { side, scannerType, entryPrice, stopLoss, tp1, tp2, tp3, quoteVolume24h } = params;
  if (![entryPrice, stopLoss, tp1, tp2, tp3].every((v) => Number.isFinite(v) && v > 0)) {
    return { validGeometry: false, netRiskReward: null, grossRiskReward: null };
  }
  const isLong = side === 'LONG';
  const ordered = isLong
    ? stopLoss < entryPrice && tp1 > entryPrice && tp2 >= tp1 && tp3 >= tp2
    : stopLoss > entryPrice && tp1 < entryPrice && tp2 <= tp1 && tp3 <= tp2;
  if (!ordered) {
    return { validGeometry: false, netRiskReward: null, grossRiskReward: null };
  }
  const risk = isLong ? entryPrice - stopLoss : stopLoss - entryPrice;
  const reward = isLong ? tp3 - entryPrice : entryPrice - tp3;
  const tp1Dist = isLong ? tp1 - entryPrice : entryPrice - tp1;
  if (risk <= 0 || reward <= 0 || tp1Dist < risk * 0.8 - 1e-9) {
    return { validGeometry: false, netRiskReward: null, grossRiskReward: null };
  }
  const costs = computeSignalExecutionCosts(scannerType, quoteVolume24h);
  const grossRiskPct = (risk / entryPrice) * 100;
  const grossRewardPct = (reward / entryPrice) * 100;
  const netRewardPct = grossRewardPct - costs.winCostBps / 100;
  const netRiskPct = grossRiskPct + costs.lossCostBps / 100;
  const grossRiskReward = reward / risk;
  const netRiskReward = netRiskPct > 0 && netRewardPct > 0 ? netRewardPct / netRiskPct : null;
  return { validGeometry: true, netRiskReward, grossRiskReward };
}

/**
 * Pure deterministic + AI-assisted publishing eligibility evaluator backed by
 * Signal Quality Supervisor rules and persisted signal evidence.
 */
export function evaluateSignalPublishingEligibility(
  input: SignalEligibilityInput,
): SignalEligibilityResult {
  const nowMs = input.nowMs ?? Date.now();
  const payloadRecord = input.payload as unknown as Record<string, unknown>;
  const reasons: string[] = [];
  let nextStatus: 'STALE' | 'CANCELLED' = 'CANCELLED';

  const minScore = asFiniteNumber(input.policy?.minimumQualityScore) ?? DEFAULT_SIGNAL_QUALITY_POLICY.minimumScore;
  const minRiskReward = asFiniteNumber(input.policy?.minimumRiskReward) ?? DEFAULT_SIGNAL_QUALITY_POLICY.minimumRiskReward;

  if (!input.allowFixtureInDryRun) {
    if (Boolean(input.payload.fixtureLabel) || payloadRecord.signalSnapshotSource !== 'public.market_signals') {
      reasons.push('UNVERIFIED_SIGNAL_SNAPSHOT');
    }
  }

  if (input.alreadyPublishedDuplicate) {
    reasons.push('DUPLICATE_SIGNAL_EVENT_ALREADY_PUBLISHED');
  }

  const signal = input.signal;
  if (!signal) {
    reasons.push('SIGNAL_RECORD_MISSING');
  }

  const entry = asPositiveNumber(input.payload.entryPrice ?? signal?.entry_price);
  const stopLoss = asPositiveNumber(input.payload.stopLoss ?? signal?.initial_stop);
  const tp1 = asPositiveNumber(input.payload.tp1 ?? signal?.tp1);
  const tp2 = asPositiveNumber(input.payload.tp2 ?? signal?.tp2);
  const tp3 = asPositiveNumber(input.payload.tp3 ?? signal?.tp3);
  const side = input.payload.side === 'LONG' || input.payload.side === 'SHORT'
    ? input.payload.side
    : (signal?.side === 'LONG' || signal?.side === 'SHORT' ? signal.side : null);
  const scannerType = input.payload.strategy === 'HIGH_RISK' || signal?.scanner_type === 'HIGH_RISK'
    ? 'HIGH_RISK'
    : 'STANDARD';

  const indicators = extractTechnicalIndicators(input.decision, input.researchSnapshot);
  const technicalSummary = buildTechnicalSummary(indicators, input.decision);

  let computedNetRr: number | null = null;
  if (!side || entry === null || stopLoss === null || tp1 === null || tp2 === null || tp3 === null) {
    reasons.push('INCOMPLETE_SIGNAL_LEVELS');
  } else {
    const rrCheck = computeVerifiedNetRiskReward({
      side,
      scannerType,
      entryPrice: entry,
      stopLoss,
      tp1,
      tp2,
      tp3,
      quoteVolume24h: indicators?.quoteVolume24h ?? null,
    });
    if (!rrCheck.validGeometry) {
      reasons.push('INVALID_SIGNAL_LEVEL_GEOMETRY');
    } else if (rrCheck.netRiskReward === null || rrCheck.netRiskReward < minRiskReward) {
      reasons.push('NET_RISK_REWARD_BELOW_MINIMUM');
    }
    computedNetRr = rrCheck.netRiskReward;
  }

  const decision = input.decision;
  const decisionStatus = normalizeDecisionStatus(decision?.decision_status);
  const decisionScore = asFiniteNumber(decision?.quality_score ?? signal?.quality_score);
  const decisionRr = asFiniteNumber(decision?.risk_reward);
  const effectiveRr = decisionRr ?? computedNetRr;
  const aiVerdict = extractAiVerdictFromDecision(decision);

  if (!decision) {
    reasons.push('QUALITY_DECISION_MISSING');
  } else {
    if (decisionStatus === 'WAIT') {
      reasons.push('SIGNAL_VERDICT_WAIT');
    } else if (decisionStatus === 'REJECT') {
      reasons.push('SIGNAL_VERDICT_REJECT');
    } else if (decisionStatus !== 'APPROVE') {
      reasons.push('SIGNAL_VERDICT_NOT_APPROVE');
    }

    if (decision.deterministic_approved !== true) {
      reasons.push('DETERMINISTIC_QUALIFICATION_FAILED');
    }

    const combinedFlags = new Set([
      ...asStringArray(decision.reasons),
      ...asStringArray(decision.risk_flags),
    ]);
    for (const blockingFlag of ['DUPLICATE_SIGNAL', 'STALE_ENTRY', 'EVIDENCE_INCOMPLETE']) {
      if (combinedFlags.has(blockingFlag)) {
        reasons.push(blockingFlag);
      }
    }

    if (decisionScore === null || decisionScore < minScore) {
      reasons.push('QUALITY_SCORE_BELOW_MINIMUM');
    }
    if (decisionRr === null || decisionRr < minRiskReward) {
      reasons.push('DECISION_RISK_REWARD_BELOW_MINIMUM');
    }
    if (signal?.quality_approved === false) {
      reasons.push('SIGNAL_QUALITY_NOT_APPROVED');
    }

    if (aiVerdict !== 'APPROVE') {
      reasons.push(aiVerdict ? `AI_VERDICT_${aiVerdict}` : 'AI_APPROVAL_REQUIRED');
    }
  }

  const sourceMetadata = asRecord(input.sourceEvent?.metadata);
  const exchangeEvidenceSource = typeof sourceMetadata?.priceSource === 'string'
    ? sourceMetadata.priceSource
    : null;
  const triggerPrice = input.sourceEvent?.event_price ?? input.payload.eventPrice ?? null;

  if (signal) {
    const payloadExpiresMs = Date.parse(input.payload.expiresAt);
    const persistedExpiresMs = signal.expires_at ? Date.parse(signal.expires_at) : Number.NaN;

    if (input.eventType === 'ENTRY_READY') {
      const generatedAtMs = Date.parse(input.payload.generatedAt);
      const ageMs = nowMs - generatedAtMs;
      if (
        !Number.isFinite(ageMs)
        || ageMs < 0
        || ageMs > input.maximumSignalAgeSeconds * 1000
        || signal.status !== 'ACTIVE'
        || signal.entry_status !== 'OPEN'
        || !Number.isFinite(payloadExpiresMs)
        || !Number.isFinite(persistedExpiresMs)
        || nowMs >= payloadExpiresMs
        || nowMs >= persistedExpiresMs
      ) {
        reasons.push('STALE_OR_EXPIRED_SIGNAL');
        nextStatus = 'STALE';
      }
    } else if (input.eventType === 'ENTRY_TRIGGERED') {
      if (['CANCELLED', 'INVALIDATED', 'ENTRY_INVALIDATED', 'MISSED', 'AMBIGUOUS', 'STOP_LOSS_HIT'].includes(signal.status)) {
        reasons.push(`SIGNAL_${signal.status}`);
      } else if (['TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'COMPLETED'].includes(signal.status)) {
        reasons.push(`SIGNAL_${signal.status}`);
        nextStatus = 'STALE';
      } else if (
        signal.status === 'EXPIRED'
        || (Number.isFinite(persistedExpiresMs) && nowMs >= persistedExpiresMs)
        || (Number.isFinite(payloadExpiresMs) && nowMs >= payloadExpiresMs)
      ) {
        reasons.push('SIGNAL_EXPIRED_BEFORE_ENTRY');
        nextStatus = 'STALE';
      }
      if (input.requirePersistedExchangeEvidence && exchangeEvidenceSource !== 'BINANCE_USDM_KLINES_HIGH_LOW') {
        reasons.push('UNVERIFIED_EXCHANGE_ENTRY_EVIDENCE');
      }
    } else if (['TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'SL_HIT'].includes(input.eventType)) {
      if (['CANCELLED', 'INVALIDATED', 'ENTRY_INVALIDATED', 'MISSED', 'AMBIGUOUS'].includes(signal.status)) {
        reasons.push(`SIGNAL_${signal.status}`);
      } else {
        const allowedStatuses: Record<'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT' | 'SL_HIT', string[]> = {
          TP1_HIT: ['TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'COMPLETED'],
          TP2_HIT: ['TP2_HIT', 'TP3_HIT', 'COMPLETED'],
          TP3_HIT: ['TP3_HIT', 'COMPLETED'],
          SL_HIT: ['STOP_LOSS_HIT'],
        };
        const expected = allowedStatuses[input.eventType as 'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT' | 'SL_HIT'];
        if (!expected.includes(signal.status)) {
          reasons.push('MILESTONE_STATUS_MISMATCH');
        }
      }
      if (input.requirePersistedExchangeEvidence && exchangeEvidenceSource !== 'BINANCE_USDM_KLINES_HIGH_LOW') {
        reasons.push('UNVERIFIED_EXCHANGE_MILESTONE_EVIDENCE');
      }
    }
  }

  const dedupedReasons = [...new Set(reasons)];
  return {
    eligible: dedupedReasons.length === 0,
    ...(dedupedReasons.length > 0 ? { nextStatus } : {}),
    reasons: dedupedReasons,
    summaryReason: dedupedReasons.length === 0
      ? 'Signal qualified for Binance Square publication.'
      : `Signal ineligible for Square publishing (${dedupedReasons.join(', ')}).`,
    qualityScore: decisionScore,
    riskReward: effectiveRr,
    decisionStatus,
    deterministicApproved: decision?.deterministic_approved === true,
    aiAssistedRequired: input.aiAssistedPublishingEnabled,
    aiVerdict,
    exchangeEvidenceSource,
    triggerPrice,
    technicalSummary,
    technicalIndicators: indicators,
  };
}

export async function isAiAssistedSquarePublishingEnabled(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (env.SQUARE_AI_ASSISTED_PUBLISHING === 'true') return true;
  if (isAiHubSignalSupervisorRequested(env)) return true;

  try {
    const [supervisorRes, agentRes] = await Promise.all([
      query<{ emergency_stop: boolean; external_calls_enabled: boolean }>(
        `SELECT emergency_stop, external_calls_enabled
           FROM public.ai_supervisor_settings
          WHERE singleton_id = TRUE`,
      ),
      query<{ enabled: boolean }>(
        `SELECT enabled
           FROM public.ai_advisory_agents
          WHERE agent_role = 'SQUARE_CONTENT'
          ORDER BY priority ASC, id ASC
          LIMIT 1`,
      ),
    ]);
    const supervisor = supervisorRes.rows[0];
    const squareAgent = agentRes.rows[0];
    return Boolean(
      supervisor
      && !supervisor.emergency_stop
      && supervisor.external_calls_enabled
      && squareAgent?.enabled,
    );
  } catch {
    return false;
  }
}

export async function verifySquareSignalEligibility(params: {
  queueId?: string;
  signalId: string;
  eventId?: string;
  eventType: SquareEventType;
  payload: SquareSignalPayload;
  maximumSignalAgeSeconds: number;
  nowMs?: number;
  allowFixtureInDryRun?: boolean;
}): Promise<SignalEligibilityResult> {
  const [
    signalRes,
    qualitySettingsRes,
    aiAssistedEnabled,
    sourceEventRes,
    researchRes,
    duplicateRes,
  ] = await Promise.all([
    query<PersistedMarketSignalRow>(
      `SELECT id::TEXT AS id, signal_key, scanner_type, symbol, side, timeframe,
              status, entry_status, generated_at, expires_at,
              entry_price::TEXT AS entry_price, initial_stop::TEXT AS initial_stop,
              tp1::TEXT AS tp1, tp2::TEXT AS tp2, tp3::TEXT AS tp3,
              setup_score, quality_decision_id::TEXT AS quality_decision_id,
              quality_score, quality_approved
         FROM public.market_signals
        WHERE id = $1`,
      [params.signalId],
    ),
    query<{ minimum_quality_score: number; minimum_risk_reward: string | number }>(
      `SELECT minimum_quality_score, minimum_risk_reward
         FROM public.signal_quality_settings
        WHERE id = 1`,
    ).catch(() => ({ rows: [] as Array<{ minimum_quality_score: number; minimum_risk_reward: string | number }> })),
    isAiAssistedSquarePublishingEnabled(),
    params.eventId
      ? query<SourceSignalEventRow>(
          `SELECT se.event_type, se.event_price::TEXT AS event_price, se.metadata
             FROM public.square_signal_events sse
             JOIN public.signal_events se ON se.id = sse.source_event_id
            WHERE sse.id = $1`,
          [params.eventId],
        ).catch(() => ({ rows: [] as SourceSignalEventRow[] }))
      : Promise.resolve({ rows: [] as SourceSignalEventRow[] }),
    query<{
      indicator_snapshot: unknown;
      volume_snapshot: unknown;
      market_structure_snapshot: unknown;
    }>(
      `SELECT indicator_snapshot, volume_snapshot, market_structure_snapshot
         FROM public.signal_research_snapshots
        WHERE signal_id = $1`,
      [params.signalId],
    ).catch(() => ({
      rows: [] as Array<{
        indicator_snapshot: unknown;
        volume_snapshot: unknown;
        market_structure_snapshot: unknown;
      }>,
    })),
    params.eventType !== 'TRAILING_UPDATED'
      ? query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM public.square_post_history h
               JOIN public.square_signal_events e ON e.id = h.signal_event_id
              WHERE e.signal_id = $1
                AND e.event_type = $2
                AND h.status IN ('PUBLISHED', 'UNKNOWN_SUBMISSION_OUTCOME')
                AND ($3::BIGINT IS NULL OR h.queue_id <> $3::BIGINT)
           ) AS exists`,
          [params.signalId, params.eventType, params.queueId ? Number(params.queueId) : null],
        ).catch(() => ({ rows: [{ exists: false }] }))
      : Promise.resolve({ rows: [{ exists: false }] }),
  ]);

  const signal = signalRes.rows[0] ?? null;
  let decision: PersistedQualityDecisionRow | null = null;
  if (signal) {
    const decisionRes = await query<PersistedQualityDecisionRow>(
      `SELECT id::TEXT AS id, signal_key, quality_score, risk_reward::TEXT AS risk_reward,
              deterministic_approved, effective_approved, shadow_mode,
              decision_status, risk_flags, reasons, components, ai_advisory,
              input_snapshot, created_at
         FROM public.signal_quality_decisions
        WHERE ($1::BIGINT IS NOT NULL AND id = $1::BIGINT)
           OR signal_id = $2::BIGINT
           OR ($3::TEXT IS NOT NULL AND signal_key = $3::TEXT)
        ORDER BY ($1::BIGINT IS NOT NULL AND id = $1::BIGINT) DESC, created_at DESC, id DESC
        LIMIT 1`,
      [
        signal.quality_decision_id ? Number(signal.quality_decision_id) : null,
        Number(params.signalId),
        signal.signal_key ?? null,
      ],
    );
    decision = decisionRes.rows[0] ?? null;
  }

  const settingsRow = qualitySettingsRes.rows[0];
  let sourceEvent = sourceEventRes.rows[0] ?? null;
  if (
    params.eventType === 'ENTRY_TRIGGERED'
    && asRecord(sourceEvent?.metadata)?.priceSource !== 'BINANCE_USDM_KLINES_HIGH_LOW'
  ) {
    const fallbackEventRes = await query<SourceSignalEventRow>(
      `SELECT event_type, event_price::TEXT AS event_price, metadata
         FROM public.signal_events
        WHERE signal_id = $1
          AND event_type = 'ENTRY_TRIGGERED'
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [params.signalId],
    ).catch(() => ({ rows: [] as SourceSignalEventRow[] }));
    if (fallbackEventRes.rows[0]) {
      sourceEvent = fallbackEventRes.rows[0];
    }
  }
  const isMilestoneEvent = ['ENTRY_TRIGGERED', 'TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'SL_HIT'].includes(params.eventType);

  return evaluateSignalPublishingEligibility({
    eventType: params.eventType,
    payload: params.payload,
    nowMs: params.nowMs,
    maximumSignalAgeSeconds: params.maximumSignalAgeSeconds,
    aiAssistedPublishingEnabled: aiAssistedEnabled,
    signal,
    decision,
    policy: settingsRow
      ? {
          minimumQualityScore: settingsRow.minimum_quality_score,
          minimumRiskReward: asFiniteNumber(settingsRow.minimum_risk_reward),
        }
      : undefined,
    sourceEvent,
    requirePersistedExchangeEvidence: isMilestoneEvent && Boolean(params.eventId) && !params.allowFixtureInDryRun,
    alreadyPublishedDuplicate: Boolean(duplicateRes.rows[0]?.exists),
    researchSnapshot: researchRes.rows[0] ?? null,
    allowFixtureInDryRun: params.allowFixtureInDryRun,
  });
}

export function enrichPayloadWithEligibility(
  payload: SquareSignalPayload,
  eligibility: SignalEligibilityResult,
): SquareSignalPayload {
  return {
    ...payload,
    qualityScore: eligibility.qualityScore ?? payload.qualityScore ?? null,
    riskReward: eligibility.riskReward ?? payload.riskReward ?? null,
    decisionStatus: eligibility.decisionStatus ?? payload.decisionStatus ?? null,
    aiVerdict: eligibility.aiVerdict ?? payload.aiVerdict ?? null,
    technicalSummary: eligibility.technicalSummary ?? payload.technicalSummary ?? null,
    technicalIndicators: eligibility.technicalIndicators ?? payload.technicalIndicators ?? null,
    exchangeEvidenceSource: eligibility.exchangeEvidenceSource ?? payload.exchangeEvidenceSource ?? null,
    triggerPrice: eligibility.triggerPrice ?? payload.triggerPrice ?? null,
    demoMode: payload.demoMode ?? true,
    environmentLabel: payload.environmentLabel ?? (payload.fixtureLabel ? payload.fixtureLabel : 'DEMO / Testing'),
  };
}
