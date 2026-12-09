import { NextRequest, NextResponse } from 'next/server';
import { AuthError } from '../../../lib/auth';
import { marketScannerQuerySchema } from '../../../smartexit/apps/api/src/schemas';
import { recommendedMaxAgeSeconds } from '../../../smartexit/apps/api/src/services/market-scanner';
import type { MarketScannerCandidate } from '../../../smartexit/apps/api/src/services/market-scanner';
import { applyScannerSignalValidity, savedScannerCandidate } from '../../../lib/scanner-snapshot';
import { scannerCoverageModes, scannerRanks, scannerSymbolPrefix, type SavedScannerResponse } from '../../../lib/scanner-universe';
import {
  defaultNotificationSystemSettings,
  getPersistedSignalMetadata,
  getNotificationSystemSettings,
  signalKeyForCandidate,
} from '../../../lib/notifications';
import { getSavedScannerUniverse } from '../../../lib/scanner-coins';
import { query } from '../../../lib/db';
import { requirePremiumUser, SubscriptionError } from '../../../lib/subscriptions';
import { z } from 'zod';
import { resolveSmartExitIntelligence } from '../../../lib/smart-exit-intelligence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const querySchema = marketScannerQuerySchema.extend({
  coverage: z.enum(scannerCoverageModes).default('saved'),
  symbol: z.string().trim().transform((symbol) => symbol.toUpperCase()).pipe(z.string().regex(scannerSymbolPrefix)).default(''),
  rank: z.enum(scannerRanks).optional(),
  page: z.coerce.number().int().min(1).max(1_000).default(1),
}).strict();
const noStore = { 'Cache-Control': 'no-store' };

type QualityDecisionSummary = {
  signalKey: string;
  qualityScore: number;
  aiScore: number | null;
  decisionStatus: string;
  deterministicApproved: boolean;
  effectiveApproved: boolean;
  shadowMode: boolean;
  reasons: string[];
  aiStatus: string | null;
  aiVerdict: string | null;
  aiReason: string | null;
  isFinalApproved: boolean;
};

type PersistedVerifiedSignal = {
  id: string;
  signalKey: string;
  symbol: string;
  timeframe: string;
  side: string;
  score: number;
  entryPrice: number;
  entryZone: { low: number; high: number } | null;
  initialStop: number;
  tp1: number;
  tp2: number;
  tp3: number | null;
  generatedAt: string;
  expiresAt: string;
  status: string;
  qualityDecision: QualityDecisionSummary | null;
};

function parseQualityDecisionSummary(row: {
  signal_key: string;
  quality_score: number | null;
  decision_status: string | null;
  deterministic_approved: boolean | null;
  effective_approved: boolean | null;
  shadow_mode: boolean | null;
  reasons: unknown;
  ai_advisory: unknown;
}): QualityDecisionSummary {
  const advisory = row.ai_advisory && typeof row.ai_advisory === 'object'
    ? row.ai_advisory as Record<string, unknown>
    : null;
  const rawAiVerdict = advisory?.verdict ?? advisory?.decision;
  const aiVerdict = typeof rawAiVerdict === 'string' ? rawAiVerdict : null;
  const aiScore = typeof advisory?.quality_score === 'number' && Number.isFinite(advisory.quality_score)
    ? advisory.quality_score
    : null;
  const aiReason = typeof advisory?.reason === 'string' && advisory.reason.trim()
    ? advisory.reason.trim()
    : Array.isArray(advisory?.risks) && typeof advisory.risks[0] === 'string'
      ? advisory.risks[0]
      : null;
  const deterministicApproved = Boolean(row.deterministic_approved);
  const isFinalApproved = deterministicApproved && advisory?.source === 'AI_HUB' && aiVerdict === 'APPROVE';
  return {
    signalKey: String(row.signal_key),
    qualityScore: Number(row.quality_score ?? 0),
    aiScore,
    decisionStatus: String(row.decision_status ?? 'WAIT'),
    deterministicApproved,
    effectiveApproved: Boolean(row.effective_approved),
    shadowMode: Boolean(row.shadow_mode),
    reasons: Array.isArray(row.reasons) ? row.reasons.map((r) => String(r)) : [],
    aiStatus: typeof advisory?.status === 'string' ? advisory.status : null,
    aiVerdict,
    aiReason,
    isFinalApproved,
  };
}

function hasValidSetup(candidate: MarketScannerCandidate) {
  if (!candidate.setup || candidate.side === 'WAIT') return false;
  const { initialStop, entryPrice, tp1, tp2, tp3 } = candidate.setup;
  const levels = [initialStop, entryPrice, tp1, tp2, tp3];
  if (!levels.every((level) => Number.isFinite(level) && level > 0)) return false;
  const direction = candidate.side === 'LONG' ? 1 : -1;
  return levels.slice(1).every((level, index) => direction * (level - levels[index]!) > 0);
}

export async function GET(request: NextRequest) {
  try {
    await requirePremiumUser({ reconcile: false });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof AuthError || error instanceof SubscriptionError ? error.message : 'Scanner access could not be verified. Try again.',
        ...(error instanceof SubscriptionError ? { code: error.code } : {}),
      },
      { status: error instanceof AuthError || error instanceof SubscriptionError ? error.status : 503, headers: noStore },
    );
  }

  if (process.env.SMARTEXIT_BACKEND_URL?.trim()) {
    const { forwardRequestToBackend, shouldForwardToBackend } = await import('../../../lib/backend-proxy');
    if (shouldForwardToBackend()) {
      try {
        const forwarded = await forwardRequestToBackend(
          request,
          `${request.nextUrl.pathname}${request.nextUrl.search}`,
        );
        if (forwarded) return forwarded;
      } catch {
        // Fall through to local database-backed scanner view on upstream proxy timeout/error
      }
    }
  }

  const parsed = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success || (parsed.data.coverage !== 'saved' && parsed.data.rank)) {
    return NextResponse.json({ error: 'Choose a supported timeframe, coverage and symbol prefix.' }, { status: 422, headers: noStore });
  }
  const { coverage, symbol, rank = null, page, ...configuration } = parsed.data;
  configuration.maxAgeSeconds = Math.min(configuration.maxAgeSeconds, recommendedMaxAgeSeconds(configuration.timeframe));

  try {
    const universe = await getSavedScannerUniverse({
      timeframe: configuration.timeframe, coverage, symbol, rank, page, limit: configuration.limit,
      maxAgeSeconds: configuration.maxAgeSeconds,
    });
    const now = Date.now();
    const scanDurationMs: number | null = null;

    let cbStatus: { state: string; cooldownUntil: number | null; reason: string | null; usedWeight1m?: number; weightLimit1m?: number } = { state: 'CLOSED', cooldownUntil: null, reason: null };
    let v2State: Record<string, unknown> | null = null;
    let backgroundScannerEnabled = false;
    try {
      const { ensureBinanceCooldownHydrated } = await import('../../../lib/binance-rate-limit-db');
      cbStatus = await ensureBinanceCooldownHydrated(now);
      const { getScannerV2State, isBackgroundScannerEnabled, startFiveMinuteScheduler } = await import('../../../lib/scanner-scheduler');
      backgroundScannerEnabled = isBackgroundScannerEnabled();
      if (backgroundScannerEnabled) {
        startFiveMinuteScheduler();
      }
      v2State = (await getScannerV2State()) as unknown as Record<string, unknown>;
    } catch (error) {
      if (!process.env.NODE_TEST_CONTEXT) throw error;
    }

    let rotationState: Record<string, unknown> | null = null;
    try {
      const { query } = await import('../../../lib/db');
      const rotRes = await query<{ value_json: Record<string, unknown> }>(
        `SELECT value_json FROM public.app_settings WHERE key = 'scanner_rotation_state'`,
      );
      rotationState = rotRes.rows[0]?.value_json ?? null;
    } catch {
      // non-blocking
    }

    let settings = defaultNotificationSystemSettings();
    let notificationWarning = '';
    const candidates: MarketScannerCandidate[] = coverage === 'eligible' ? [] : universe.rows.flatMap(({ candidate, savedScanAt }) =>
      candidate && savedScanAt ? [savedScannerCandidate(candidate, savedScanAt, configuration.maxAgeSeconds, now)] : []);
    let signalMap: Record<string, Awaited<ReturnType<typeof getPersistedSignalMetadata>>[string] | null> = {};
    let qualityDecisionMap: Record<string, QualityDecisionSummary | null> = {};
    let persistedSignalMap: Record<string, PersistedVerifiedSignal | null> = {};
    let lifecycleUnavailable = false;
    let qualificationUnavailable = false;
    const ready = candidates.filter((candidate) => candidate.status === 'READY' && candidate.side !== 'WAIT' && candidate.lastCandleCloseAt);
    const candidateSymbols = candidates.map((candidate) => candidate.symbol);
    const persistedSignalsPromise = candidateSymbols.length
      ? query<{
          id: string;
          signal_key: string;
          symbol: string;
          timeframe: string;
          side: string;
          setup_score: number;
          entry_price: string;
          entry_zone_low: string;
          entry_zone_high: string;
          initial_stop: string;
          tp1: string;
          tp2: string;
          tp3: string | null;
          generated_at: string;
          expires_at: string;
          status: string;
          quality_score: number | null;
          decision_status: string | null;
          deterministic_approved: boolean | null;
          effective_approved: boolean | null;
          shadow_mode: boolean | null;
          quality_reasons: unknown;
          ai_advisory: unknown;
        }>(
          `SELECT DISTINCT ON (s.symbol)
                  s.id::text AS id, s.signal_key, s.symbol, s.timeframe, s.side, s.setup_score,
                  s.entry_price::text, s.entry_zone_low::text, s.entry_zone_high::text,
                  s.initial_stop::text, s.tp1::text, s.tp2::text, s.tp3::text,
                  s.generated_at, s.expires_at, s.status,
                  qd.quality_score, qd.decision_status, qd.deterministic_approved,
                  qd.effective_approved, qd.shadow_mode, qd.reasons AS quality_reasons, qd.ai_advisory
             FROM public.market_signals s
             LEFT JOIN LATERAL (
               SELECT quality_score, decision_status, deterministic_approved, effective_approved,
                      shadow_mode, reasons, ai_advisory
                 FROM public.signal_quality_decisions qd
                WHERE qd.signal_id = s.id OR qd.signal_key = s.signal_key
                ORDER BY (qd.signal_id = s.id) DESC, qd.id DESC
                LIMIT 1
             ) qd ON TRUE
            WHERE s.scanner_type = 'STANDARD'
              AND s.timeframe = $1
              AND s.symbol = ANY($2::text[])
              AND s.status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')
              AND s.expires_at > NOW()
              AND public.signal_quality_allows(s.id)
            ORDER BY s.symbol, s.generated_at DESC, s.id DESC`,
          [configuration.timeframe, candidateSymbols],
        )
      : Promise.resolve({ rows: [] });
    if (ready.length || candidateSymbols.length) {
      const readyKeys = ready.map(signalKeyForCandidate);
      const [configurationResult, metadataResult, qualityResult, persistedResult] = await Promise.allSettled([
        ready.length ? getNotificationSystemSettings() : Promise.resolve(settings),
        ready.length ? getPersistedSignalMetadata(ready) : Promise.resolve({}),
        ready.length
          ? query<{
              signal_key: string;
              quality_score: number;
              decision_status: string;
              deterministic_approved: boolean;
              effective_approved: boolean;
              shadow_mode: boolean;
              reasons: unknown;
              ai_advisory: unknown;
            }>(
              `SELECT signal_key, quality_score, decision_status, deterministic_approved, effective_approved, shadow_mode, reasons, ai_advisory
               FROM public.signal_quality_decisions
               WHERE signal_key = ANY($1::text[])`,
              [readyKeys],
            )
          : Promise.resolve({ rows: [] }),
        persistedSignalsPromise,
      ]);
      if (configurationResult.status === 'fulfilled') settings = configurationResult.value;
      else if (ready.length) qualificationUnavailable = true;
      lifecycleUnavailable = ready.length > 0 && metadataResult.status === 'rejected';
      if (metadataResult.status === 'fulfilled') {
        const metaValue = metadataResult.value as Record<string, Awaited<ReturnType<typeof getPersistedSignalMetadata>>[string] | null>;
        signalMap = Object.fromEntries(ready.map((candidate) =>
          [candidate.symbol, metaValue[signalKeyForCandidate(candidate)] ?? null],
        ));
      }
      if (qualityResult.status === 'fulfilled') {
        const byKey = new Map(qualityResult.value.rows.map((row) => [row.signal_key, row]));
        qualityDecisionMap = Object.fromEntries(ready.map((candidate) => {
          const row = byKey.get(signalKeyForCandidate(candidate));
          if (!row) return [candidate.symbol, null];
          return [candidate.symbol, parseQualityDecisionSummary(row)];
        }));
      }
      if (persistedResult.status === 'fulfilled') {
        persistedSignalMap = Object.fromEntries(persistedResult.value.rows.map((row) => {
          const low = Number(row.entry_zone_low);
          const high = Number(row.entry_zone_high);
          return [
            row.symbol,
            {
              id: row.id,
              signalKey: row.signal_key,
              symbol: row.symbol,
              timeframe: row.timeframe,
              side: row.side,
              score: Number(row.setup_score ?? 0),
              entryPrice: Number(row.entry_price),
              entryZone: Number.isFinite(low) && Number.isFinite(high) && low > 0 && high >= low ? { low, high } : null,
              initialStop: Number(row.initial_stop),
              tp1: Number(row.tp1),
              tp2: Number(row.tp2),
              tp3: row.tp3 == null ? null : Number(row.tp3),
              generatedAt: row.generated_at,
              expiresAt: row.expires_at,
              status: row.status,
              qualityDecision: row.decision_status
                ? parseQualityDecisionSummary({
                    signal_key: row.signal_key,
                    quality_score: row.quality_score,
                    decision_status: row.decision_status,
                    deterministic_approved: row.deterministic_approved,
                    effective_approved: row.effective_approved,
                    shadow_mode: row.shadow_mode,
                    reasons: row.quality_reasons,
                    ai_advisory: row.ai_advisory,
                  })
                : null,
            },
          ];
        }));
      }
      if (lifecycleUnavailable) notificationWarning = 'Signal validity could not be verified. Saved prices may be shown while setup levels are withheld.';
      else if (qualificationUnavailable) notificationWarning = 'Signal qualification settings could not be checked. Saved prices may be shown while setup levels are withheld.';
    }
    const serverNow = Date.now();
    const minimumScore = Math.max(configuration.minimumScore, settings.minimumSetupScore);
    const displayedCandidates = candidates.map((candidate) => {
      const aged = savedScannerCandidate(candidate, candidate.scannedAt ?? '', configuration.maxAgeSeconds, serverNow);
      if (aged.status !== 'READY') return aged;
      if (!hasValidSetup(aged)) {
        return { ...aged, status: 'WAIT' as const, side: 'WAIT' as const, setup: null,
          rationale: 'The saved setup has invalid reference levels.' };
      }
      if (lifecycleUnavailable || qualificationUnavailable || !Number.isFinite(aged.score.value) || (aged.score.value ?? -1) < minimumScore) {
        return { ...aged, status: 'WAIT' as const, side: 'WAIT' as const, setup: null,
          rationale: notificationWarning || 'Saved setup score is below the selected minimum.' };
      }
      return applyScannerSignalValidity(aged, signalMap[candidate.symbol], serverNow);
    });
    const lastSavedAt = Date.parse(universe.latest_saved_at ?? '');
    const updatedAt = Number.isFinite(lastSavedAt) && lastSavedAt <= serverNow ? new Date(lastSavedAt).toISOString() : null;
    const lastUniverseSync = Date.parse(universe.universe_synced_at ?? '');
    const universeStatus = !universe.saved_count ? 'NO_SAVED_RESULTS' :
      universe.recent_until.some(expiry => expiry >= serverNow) ? 'RECENT_CACHE' : 'STALE_CACHE';
    const result: SavedScannerResponse = {
      exchange: 'BINANCE',
      market: 'USDⓈ-M FUTURES',
      source: 'Saved Binance USDⓈ-M USDT perpetual scanner data',
      updatedAt,
      timeframe: configuration.timeframe,
      configuration: { ...configuration, minimumScore },
      status: universeStatus,
      selection: { coverage, symbol, rank, page, limit: configuration.limit },
      eligibleCount: universe.eligible_count,
      universeSyncedAt: Number.isFinite(lastUniverseSync) && lastUniverseSync <= serverNow ? new Date(lastUniverseSync).toISOString() : null,
      savedCount: universe.saved_count,
      recentUntil: universe.recent_until,
      watchlistCount: universe.watchlist_count,
      matchingCount: universe.matching_count,
      instruments: universe.rows.map(({ symbol, baseAsset, eligible, watchlist, savedScanAt }) =>
        ({ symbol, baseAsset, eligible, watchlist, savedScanAt })),
      candidates: displayedCandidates,
    };
    const isGlobalCooldown = cbStatus.state === 'OPEN' || v2State?.state === 'RATE_LIMIT_COOLDOWN';
    return NextResponse.json({
      data: result,
      diagnostics: {
        discoveredCount: universe.eligible_count,
        eligibleCount: universe.eligible_count,
        scannedCount: typeof v2State?.successfulCount === 'number' && typeof v2State?.failedCount === 'number'
          ? v2State.successfulCount + v2State.failedCount
          : Number(rotationState?.lastScannedCount ?? displayedCandidates.length),
        successfulCount: typeof v2State?.successfulCount === 'number'
          ? v2State.successfulCount
          : Number(rotationState?.lastSuccessfulCount ?? displayedCandidates.length),
        failedCount: typeof v2State?.failedCount === 'number'
          ? v2State.failedCount
          : Number(rotationState?.lastFailedCount ?? 0),
        skippedCount: typeof v2State?.skippedCount === 'number'
          ? v2State.skippedCount
          : Number(rotationState?.lastSkippedCount ?? 0),
        rejectedCount: Math.max(0, universe.matching_count - ready.length),
        qualifiedCount: ready.length,
        scanDurationMs: scanDurationMs ?? (typeof v2State?.durationMs === 'number' ? v2State.durationMs : typeof rotationState?.lastDurationMs === 'number' ? rotationState.lastDurationMs : null),
        lastScanTimestamp: typeof v2State?.lastSuccessfulScanAt === 'string' ? v2State.lastSuccessfulScanAt : universe.latest_saved_at,
        batchIndex: typeof v2State?.completedBatches === 'number'
          ? v2State.completedBatches
          : typeof rotationState?.lastBatchIndex === 'number' ? rotationState.lastBatchIndex : 1,
        totalBatches: typeof v2State?.totalBatches === 'number' && v2State.totalBatches > 0
          ? v2State.totalBatches
          : typeof rotationState?.lastTotalBatches === 'number'
            ? rotationState.lastTotalBatches
            : Math.max(1, Math.ceil(universe.eligible_count / 32)),
        cycleId: typeof v2State?.cycleId === 'string' ? v2State.cycleId : typeof rotationState?.cycleId === 'string' ? rotationState.cycleId : 'CYCLE-1',
        backgroundScannerEnabled,
      },
      circuitBreaker: {
        state: cbStatus.state,
        cooldownUntil: cbStatus.cooldownUntil,
        reason: isGlobalCooldown ? 'Market data temporarily unavailable. Automatic recovery in progress.' : null,
        usedWeight1m: cbStatus.usedWeight1m ?? 0,
        weightLimit1m: cbStatus.weightLimit1m ?? 1200,
      },
      v2State,
      marketIntelligence: await resolveSmartExitIntelligence(),
      signalMetadata: {
        signals: signalMap,
        qualityDecisions: qualityDecisionMap,
        persistedSignals: persistedSignalMap,
        serverNow: new Date(serverNow).toISOString(),
      },
      ...(notificationWarning ? { notificationWarning } : {}),
    }, { headers: noStore });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' &&
      /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
    if (code) console.error('Saved scanner database read failed', { code });
    return NextResponse.json(
      { error: 'Saved scanner data could not be read. Retry the saved results or contact an administrator if it persists.' },
      { status: 503, headers: noStore },
    );
  }
}
