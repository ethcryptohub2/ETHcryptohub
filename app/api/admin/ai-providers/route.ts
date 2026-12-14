import { createDatabaseAdvisorySupervisor } from '../../../../lib/ai/database-supervisor';
import { externalAiEnabled, resolveRuntimeMaxCostRaw } from '../../../../lib/ai/database-runtime';
import { buildRuntimeProvider } from '../../../../lib/ai/provider-runtime-factory';
import type { Provider } from '../../../../lib/ai/gateway';

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { normalizeProviderId, providerIdInputSchema } from '../../../../lib/ai/provider-id';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../../lib/http';
import { encryptApiKey, decryptApiKey, keyLast4 } from '../../../../lib/ai/key-encryption';
import { createAdvisorySupervisor } from '../../../../lib/ai/supervisor';
import { isAllowedProviderEndpoint, requiresNewProviderKey } from '../../../../lib/ai/provider-security';
import { discoverProviderModels } from '../../../../lib/ai/model-discovery';
import { providerFailureCooldownMs } from '../../../../lib/ai/test-budget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

async function refreshModelCatalogAfterSave(input: {
  providerId: number;
  providerType: string;
  apiBaseUrl: string;
  apiKey: string;
  apiVersion: string;
  timeoutMs: number;
  freeCompatible: boolean;
}) {
  try {
    const catalog = await discoverProviderModels({
      providerType: input.providerType,
      apiBaseUrl: input.apiBaseUrl,
      apiKey: input.apiKey,
      apiVersion: input.apiVersion,
      timeoutMs: input.timeoutMs,
      freeCompatible: input.freeCompatible,
    });
    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [`ai_model_catalog:${input.providerId}`, JSON.stringify(catalog)],
    );
  } catch (error) {
    console.warn('[ai-provider-model-catalog refresh after save]', error instanceof Error ? error.name : 'UNKNOWN');
  }
}

const PROVIDER_TYPES = [
  'OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER', 'NARAROUTER',
  'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM',
] as const;

const providerSchema = z.object({
  providerName:         z.string().trim().min(1).max(60),
  providerType:         z.enum(PROVIDER_TYPES),
  apiBaseUrl:           z.string().trim().url().max(500),
  apiKey:               z.string().trim().max(500).optional(), // empty = keep existing
  removeApiKey:         z.literal(false).optional(),
  modelName:            z.string().trim().max(80),
  apiVersion:           z.string().trim().max(20).optional(),
  priority:             z.number().int().min(1).max(100),
  enabled:              z.boolean(),
  isFreeTier:           z.boolean(),
  dailyRequestLimit:    z.number().int().min(1).max(10_000),
  dailyTokenLimit:      z.number().int().min(0).max(10_000_000),
  maxOutputTokens:      z.number().int().min(1).max(8192),
  monthlyCostLimitUsd:  z.number().min(0).max(1000),
  timeoutMs:            z.number().int().min(1000).max(60_000),
  cooldownMs:           z.number().int().min(100).max(60_000),
  failuresBeforeOpen:   z.number().int().min(1).max(20),
}).strict();

type ProviderRow = {
  id: number;
  provider_name: string;
  provider_type: string;
  api_base_url: string;
  api_key_encrypted: string;
  api_key_last4: string;
  model_name: string;
  api_version: string;
  priority: number;
  enabled: boolean;
  is_free_tier: boolean;
  free_eligibility_verified: boolean;
  daily_request_limit: number;
  daily_token_limit: number;
  max_output_tokens: number;
  monthly_cost_limit_usd: string;
  timeout_ms: number;
  cooldown_ms: number;
  failures_before_open: number;
  created_at: string;
  updated_at: string;
};

type UsageRow = {
  provider_id: number;
  requests_total: number;
  requests_ok: number;
  requests_failed: number;
  requests_today: number;
  estimated_cost_usd: string;
  cost_today_usd: string;
  last_error: string | null;
  last_ok_at: string | null;
  last_error_at: string | null;
};

type LatestEventRow = {
  provider_id: number;
  last_tested_at: string | null;
  last_status: string | null;
  last_input_tokens: number | null;
  last_output_tokens: number | null;
  last_response_ms: number | null;
  last_error_code: string | null;
  consecutive_failures: number;
};

export type EffectiveProviderStatus =
  | 'DISABLED'
  | 'NOT_CONFIGURED'
  | 'READY_TO_TEST'
  | 'CONNECTED'
  | 'FAILED'
  | 'QUOTA_EXHAUSTED'
  | 'COOLDOWN';

function computeEffectiveStatus(
  row: ProviderRow,
  u: UsageRow | undefined,
  ev: LatestEventRow | undefined,
): { effectiveStatus: EffectiveProviderStatus; cooldownRemainingMs: number } {
  if (!row.enabled) return { effectiveStatus: 'DISABLED', cooldownRemainingMs: 0 };
  const hasKeyOrOllama = Boolean(row.api_key_encrypted) || row.provider_type === 'OLLAMA';
  if (!row.model_name.trim() || !hasKeyOrOllama) {
    return { effectiveStatus: 'NOT_CONFIGURED', cooldownRemainingMs: 0 };
  }
  const requestsToday = u?.requests_today ?? 0;
  const monthlyCap = Number(row.monthly_cost_limit_usd ?? 0);
  const freeVerified =
    process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true' &&
    (row.provider_type === 'OLLAMA'
      ? row.is_free_tier
      : row.is_free_tier && row.free_eligibility_verified && monthlyCap === 0);
  const monthCost = u ? parseFloat(u.estimated_cost_usd) : 0;
  if (
    row.daily_token_limit === 0
    || row.daily_token_limit < row.max_output_tokens
    || requestsToday >= row.daily_request_limit
    || (requestsToday + 1) * row.max_output_tokens > row.daily_token_limit
    || (!freeVerified && (monthlyCap <= 0 || monthCost >= monthlyCap))
  ) {
    return { effectiveStatus: 'QUOTA_EXHAUSTED', cooldownRemainingMs: 0 };
  }

  const lastOkMs = u?.last_ok_at ? Date.parse(u.last_ok_at) : 0;
  const lastErrMs = u?.last_error_at ? Date.parse(u.last_error_at) : 0;
  if (lastErrMs > 0 && lastErrMs > lastOkMs) {
    const consecutive = ev?.consecutive_failures ?? 0;
    const isRateLimited = ev?.last_status === 'RATE_LIMITED';
    const errorCode = ev?.last_error_code ?? u?.last_error ?? null;
    const immediateCooldown = Boolean(
      errorCode &&
      /^(CREDITS_EXHAUSTED|QUOTA_EXCEEDED|REGIONAL_RESTRICTION|AUTHENTICATION|ACCESS_DENIED|MODEL_ACCESS|RATE_LIMIT)/.test(errorCode),
    );
    const effectiveCooldownMs = Math.max(
      row.cooldown_ms,
      providerFailureCooldownMs(errorCode),
    );
    if ((consecutive >= row.failures_before_open || isRateLimited || immediateCooldown) && lastErrMs + effectiveCooldownMs > Date.now()) {
      return {
        effectiveStatus: 'COOLDOWN',
        cooldownRemainingMs: Math.max(0, lastErrMs + effectiveCooldownMs - Date.now()),
      };
    }
    return { effectiveStatus: 'FAILED', cooldownRemainingMs: 0 };
  }
  if (lastOkMs > 0) return { effectiveStatus: 'CONNECTED', cooldownRemainingMs: 0 };
  return { effectiveStatus: 'READY_TO_TEST', cooldownRemainingMs: 0 };
}

function sanitizeProviderForResponse(row: ProviderRow) {
  const verifiedFree =
    process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true' &&
    (row.provider_type === 'OLLAMA'
      ? row.is_free_tier
      : row.is_free_tier &&
        row.free_eligibility_verified &&
        Number(row.monthly_cost_limit_usd) === 0);
  return {
    id: normalizeProviderId(row.id),
    providerName: row.provider_name,
    providerType: row.provider_type,
    apiBaseUrl: row.api_base_url,
    apiKeyMasked: row.api_key_encrypted ? `••••••••${row.api_key_last4}` : '(not configured)',
    hasApiKey: Boolean(row.api_key_encrypted),
    modelName: row.model_name,
    apiVersion: row.api_version,
    priority: row.priority,
    enabled: row.enabled,
    isFreeTier: verifiedFree,
    dailyRequestLimit: row.daily_request_limit,
    dailyTokenLimit: row.daily_token_limit,
    maxOutputTokens: row.max_output_tokens,
    monthlyCostLimitUsd: parseFloat(row.monthly_cost_limit_usd),
    timeoutMs: row.timeout_ms,
    cooldownMs: row.cooldown_ms,
    failuresBeforeOpen: row.failures_before_open,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** GET — list all providers with usage stats */
export async function GET() {
  try {
    await requireAdmin();

    const [providers, usage, latestEvents] = await Promise.all([
      query<ProviderRow>(
        `SELECT * FROM public.ai_provider_configs ORDER BY priority ASC, id ASC`,
        [],
      ),
      query<UsageRow>(
        `SELECT provider_id,
                SUM(requests_total)::int AS requests_total,
                SUM(requests_ok)::int AS requests_ok,
                SUM(requests_failed)::int AS requests_failed,
                COALESCE(SUM(requests_total) FILTER (WHERE period_hour >= date_trunc('day', NOW(), 'UTC')), 0)::int AS requests_today,
                SUM(estimated_cost_usd)::text AS estimated_cost_usd,
                COALESCE(SUM(estimated_cost_usd) FILTER (WHERE period_hour >= date_trunc('day', NOW(), 'UTC')), 0)::text AS cost_today_usd,
                (ARRAY_AGG(last_error ORDER BY last_error_at DESC, period_hour DESC)
                   FILTER (WHERE last_error_at IS NOT NULL))[1] AS last_error,
                MAX(last_ok_at)::text AS last_ok_at,
                MAX(last_error_at)::text AS last_error_at
           FROM public.ai_provider_usage
          WHERE period_hour >= date_trunc('month', NOW(), 'UTC') - INTERVAL '30 days'
          GROUP BY provider_id`,
        [],
      ),
      query<LatestEventRow>(
        `SELECT p.id AS provider_id,
                ev.created_at::text AS last_tested_at,
                ev.status AS last_status,
                ev.input_tokens AS last_input_tokens,
                ev.output_tokens AS last_output_tokens,
                ev.response_ms AS last_response_ms,
                ev.sanitized_error_code AS last_error_code,
                COALESCE((
                  SELECT COUNT(*)::int
                    FROM public.ai_provider_usage_events f
                   WHERE f.provider_id = p.id
                     AND f.status IN ('FAILURE', 'RATE_LIMITED')
                     AND f.created_at > COALESCE((
                       SELECT MAX(s.created_at)
                         FROM public.ai_provider_usage_events s
                        WHERE s.provider_id = p.id AND s.status = 'SUCCESS'
                     ), '-infinity'::timestamptz)
                ), 0)::int AS consecutive_failures
           FROM public.ai_provider_configs p
           LEFT JOIN LATERAL (
             SELECT status, input_tokens, output_tokens, response_ms, sanitized_error_code, created_at
               FROM public.ai_provider_usage_events e
              WHERE e.provider_id = p.id
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT 1
           ) ev ON TRUE`,
        [],
      ).catch(() => ({ rows: [] as LatestEventRow[] })),
    ]);

    const usageMap = new Map(usage.rows.map((u) => [normalizeProviderId(u.provider_id), u]));
    const eventMap = new Map(latestEvents.rows.map((e) => [normalizeProviderId(e.provider_id), e]));

    const data = providers.rows.map((row) => {
      const pid = normalizeProviderId(row.id);
      const u = usageMap.get(pid);
      const ev = eventMap.get(pid);
      const statusInfo = computeEffectiveStatus(row, u, ev);
      return {
        ...sanitizeProviderForResponse(row),
        effectiveStatus: statusInfo.effectiveStatus,
        cooldownRemainingMs: statusInfo.cooldownRemainingMs,
        usage: (u || ev?.last_tested_at) ? {
          requestsTotal: u?.requests_total ?? 0,
          requestsOk: u?.requests_ok ?? 0,
          requestsFailed: u?.requests_failed ?? 0,
          requestsToday: u?.requests_today ?? 0,
          estimatedCostUsd: u ? parseFloat(u.estimated_cost_usd) : 0,
          lastError: u?.last_error ?? ev?.last_error_code ?? null,
          lastOkAt: u?.last_ok_at ?? null,
          lastErrorAt: u?.last_error_at ?? null,
          lastTestedAt: ev?.last_tested_at ?? u?.last_ok_at ?? u?.last_error_at ?? null,
          lastInputTokens: ev?.last_input_tokens ?? null,
          lastOutputTokens: ev?.last_output_tokens ?? null,
          lastLatencyMs: ev?.last_response_ms ?? null,
          consecutiveFailures: ev?.consecutive_failures ?? 0,
        } : null,
      };
    });

    const advisory = await loadOfflineAdvisory().catch(() => null);
    return NextResponse.json({ ok: true, providers: data, advisory }, { headers: noStore });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-providers GET]', err);
    return NextResponse.json({ error: 'Failed to load providers' }, { status: 500, headers: noStore });
  }
}

export type AdvisorySignalReference = {
  id: string;
  symbol: string;
  side: string;
  timeframe: string;
  eventType?: string;
  createdAt?: string;
};

export type AdvisoryReportSection = {
  name: string;
  status: 'AVAILABLE' | 'INCOMPLETE';
  referenceCount: number;
};

export function mapOfflineAdvisoryResponse(options: {
  sampled: number;
  mode: string;
  findings: { role: string; code: string }[];
  explanations: string[];
  signalReferences: AdvisorySignalReference[];
  reportSections: AdvisoryReportSection[];
}) {
  return {
    mode: options.mode,
    sampled: options.sampled,
    findings: options.findings,
    explanations: options.explanations,
    signalReferences: options.signalReferences,
    reportSections: options.reportSections,
  };
}

async function loadOfflineAdvisory(inspect = createAdvisorySupervisor()) {
  const result = await query<{
    closed: number; verified: number; missing_fill: boolean; trailing_without_tp1: boolean; heartbeat: string | null; active_unverified: number;
  }>(`WITH recent AS (
      SELECT exit_fill_price, exit_reason, tp1_reached_at, reconciliation_status,
             realized_pnl, commission_usdt, funding_fee_usdt, net_realized_pnl
      FROM public.trade_executions WHERE environment = 'DEMO' AND exchange = 'BINANCE'
        AND execution_status = 'CLOSED' ORDER BY id DESC LIMIT 100
    ), coverage AS (
      SELECT COUNT(*)::int AS closed,
             COUNT(*) FILTER (WHERE reconciliation_status = 'RECONCILED' AND exit_fill_price IS NOT NULL
                AND realized_pnl IS NOT NULL AND commission_usdt IS NOT NULL AND funding_fee_usdt IS NOT NULL
                AND net_realized_pnl IS NOT NULL)::int AS verified,
             COALESCE(BOOL_OR(exit_fill_price IS NULL), false) AS missing_fill,
             COALESCE(BOOL_OR(reconciliation_status = 'RECONCILED' AND exit_reason = 'TRAILING_STOP'
                AND tp1_reached_at IS NULL), false) AS trailing_without_tp1
      FROM recent
    )
    SELECT coverage.*,
      (SELECT COUNT(*)::int
         FROM public.trade_executions
        WHERE environment = 'DEMO'
          AND exchange = 'BINANCE'
          AND closed_at IS NULL
          AND execution_status IN (
            'OPEN', 'PROTECTED', 'PROTECTION_FAILED'
          )
          AND (
            sl_order_id IS NULL
            OR protection_status IS NULL
            OR protection_status NOT IN ('PROTECTED', 'TRAILING')
          )
      ) AS active_unverified,
      (SELECT value_json->>'heartbeatAt' FROM public.app_settings WHERE key = 'demo_worker_lease') AS heartbeat
    FROM coverage`);
  const row = result.rows[0];
  if (!row) return null;

  let marketSignalCount = 0;
  let staleSignalCount = 0;
  let marketAvailable = false;
  let signalReferences: AdvisorySignalReference[] = [];

  try {
    const schema = await query<{ market: string | null; events: string | null }>(
      `SELECT to_regclass('public.market_signals')::text AS market,
              to_regclass('public.signal_events')::text AS events`,
    );
    if (schema.rows[0]?.market && schema.rows[0]?.events) {
      const counts = await query<{ signal_count: number; stale_count: number }>(
        `WITH recent AS (
           SELECT id, symbol, side, timeframe, status, expires_at, entry_expires_at
             FROM public.market_signals
            ORDER BY generated_at DESC, id DESC
            LIMIT 100
         )
         SELECT COUNT(*)::int AS signal_count,
                COUNT(*) FILTER (
                  WHERE COALESCE(entry_expires_at, expires_at) < NOW()
                     OR status IN ('EXPIRED', 'MISSED', 'AMBIGUOUS', 'ENTRY_INVALIDATED')
                )::int AS stale_count
           FROM recent`,
      );
      const refs = await query<{
        id: string;
        symbol: string;
        side: string;
        timeframe: string;
        event_type: string | null;
        created_at: string | null;
      }>(
        `SELECT s.id::text AS id, s.symbol, s.side, s.timeframe,
                e.event_type, e.event_timestamp AS created_at
           FROM public.market_signals s
           LEFT JOIN LATERAL (
             SELECT event_type, event_timestamp
               FROM public.signal_events
              WHERE signal_id = s.id
              ORDER BY event_timestamp DESC, id DESC
              LIMIT 1
           ) e ON TRUE
          ORDER BY s.generated_at DESC, s.id DESC
          LIMIT 20`,
      );
      marketSignalCount = Number(counts.rows[0]?.signal_count ?? 0);
      staleSignalCount = Number(counts.rows[0]?.stale_count ?? 0);
      marketAvailable = true;
      signalReferences = refs.rows
        .filter(ref => ref.id && ref.symbol && ref.side && ref.timeframe)
        .map(ref => ({
          id: ref.id,
          symbol: ref.symbol,
          side: ref.side,
          timeframe: ref.timeframe,
          eventType: ref.event_type ?? 'REFERENCE',
          createdAt: ref.created_at ?? undefined,
        }));
    }
  } catch (error) {
    console.error('[ai-advisory-market-evidence unavailable]', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
  }

  let squareAvailable = false;
  let squareQueued = 0;
  let squareFailed = 0;
  let squareUnknownOutcome = 0;
  try {
    const schema = await query<{ square_queue: string | null }>(
      `SELECT to_regclass('public.square_post_queue')::text AS square_queue`,
    );
    if (schema.rows[0]?.square_queue) {
      const square = await query<{
        queued: number;
        failed: number;
        unknown_outcome: number;
      }>(
        `WITH recent AS (
           SELECT status
             FROM public.square_post_queue
            ORDER BY created_at DESC, id DESC
            LIMIT 100
         )
         SELECT COUNT(*)::int AS queued,
                COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed,
                COUNT(*) FILTER (WHERE status = 'UNKNOWN_SUBMISSION_OUTCOME')::int AS unknown_outcome
           FROM recent`,
      );
      squareQueued = Number(square.rows[0]?.queued ?? 0);
      squareFailed = Number(square.rows[0]?.failed ?? 0);
      squareUnknownOutcome = Number(square.rows[0]?.unknown_outcome ?? 0);
      squareAvailable = true;
    }
  } catch (error) {
    console.error('[ai-advisory-square-evidence unavailable]', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
  }

  const results = await Promise.all([
    inspect({
      kind: 'TRADE',
      environment: 'DEMO',
      position: row.active_unverified > 0 ? 'OPEN' : 'UNKNOWN',
      verifiedStop: false,
      trailingExit: false,
      recordedTp1: false,
      verifiedFill: false,
      verifiedFinancials: false,
    }),
    inspect({ kind: 'TRADE', environment: 'DEMO', position: row.closed ? 'CLOSED' : 'UNKNOWN',
      verifiedStop: false, trailingExit: row.trailing_without_tp1, recordedTp1: false,
      verifiedFill: !row.missing_fill, verifiedFinancials: row.closed === row.verified }),
    inspect({ kind: 'STRATEGY_REVIEW', environment: 'DEMO', verifiedTrades: row.verified, minimumSample: 20 }),
    inspect({ kind: 'WORKER_HEALTH', environment: 'DEMO', heartbeatMs: row.heartbeat ? Date.parse(row.heartbeat) : null,
      nowMs: Date.now(), maxAgeMs: 90_000 }),
    ...(marketAvailable ? [inspect({
      kind: 'MARKET_SIGNAL_REVIEW' as const,
      environment: 'DEMO' as const,
      signalCount: marketSignalCount,
      staleSignalCount,
      minimumSample: 1,
    })] : []),
    inspect({
      kind: 'TRADE_LIFECYCLE_REVIEW',
      environment: 'DEMO',
      anomalousPositions: row.active_unverified,
      minimumAnomalies: 0,
    }),
    inspect({
      kind: 'REPORTING_REVIEW',
      environment: 'DEMO',
      reconciledTrades: row.verified,
      closedTrades: row.closed,
    }),
    ...(squareAvailable ? [inspect({
      kind: 'SQUARE_REVIEW' as const,
      environment: 'DEMO' as const,
      queued: squareQueued,
      failed: squareFailed,
      unknownOutcome: squareUnknownOutcome,
    })] : []),
    inspect({
      kind: 'CONSOLIDATED_REVIEW',
      environment: 'DEMO',
      availableSections: [
        row.closed >= 0,
        row.active_unverified >= 0,
        row.verified >= 0,
        Boolean(row.heartbeat),
        marketAvailable,
        squareAvailable,
        true,
      ].filter(Boolean).length,
      minimumSections: 7,
    }),
  ]);
  const explanations = results.flatMap(
    result => result.explanation ? [result.explanation] : [],
  );

  const reportSections: AdvisoryReportSection[] = [
    {
      name: 'Trade and financial coverage',
      status: 'AVAILABLE',
      referenceCount: row.closed,
    },
    {
      name: 'Strategy sample',
      status: row.verified >= 20 ? 'AVAILABLE' : 'INCOMPLETE',
      referenceCount: row.verified,
    },
    {
      name: 'Worker heartbeat',
      status: row.heartbeat ? 'AVAILABLE' : 'INCOMPLETE',
      referenceCount: row.heartbeat ? 1 : 0,
    },
    {
      name: 'Market signals',
      status: marketAvailable ? 'AVAILABLE' : 'INCOMPLETE',
      referenceCount: signalReferences.length,
    },
    {
      name: 'Reporting reconciliation',
      status: row.closed === row.verified ? 'AVAILABLE' : 'INCOMPLETE',
      referenceCount: row.closed,
    },
    {
      name: 'Square publishing',
      status: squareAvailable && squareFailed === 0 && squareUnknownOutcome === 0
        ? 'AVAILABLE'
        : 'INCOMPLETE',
      referenceCount: squareQueued,
    },
  ];

  return mapOfflineAdvisoryResponse({
    mode: explanations.length ? 'AI_ASSISTED' : 'OFFLINE',
    sampled: row.closed,
    findings: results.flatMap(({ findings }) => findings),
    explanations,
    signalReferences,
    reportSections,
  });
}

/** POST — create a new provider config */
export async function POST(request: NextRequest) {
  try {
    const admin = await requireAdmin();
    if (!await validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });

    const body = await request.json() as unknown;
    if (body && typeof body === 'object' &&
        Object.keys(body).length === 1 &&
        'action' in body &&
        body.action === 'RUN_ADVISORY') {

      if (!externalAiEnabled()) {
        const advisory = await loadOfflineAdvisory();
        return NextResponse.json(
          { ok: true, advisory, externalEnabled: false },
          { headers: noStore },
        );
      }

      const controlsResult = await query<{
        emergency_stop: boolean;
        external_calls_enabled: boolean;
        daily_spend_limit_usd: string;
        max_output_tokens: number;
        request_timeout_ms: number;
      }>(
        `SELECT emergency_stop, external_calls_enabled,
                daily_spend_limit_usd, max_output_tokens, request_timeout_ms
           FROM public.ai_supervisor_settings
          WHERE singleton_id = TRUE`,
      );
      const controls = controlsResult.rows[0];
      if (!controls || controls.emergency_stop ||
          !controls.external_calls_enabled) {
        const advisory = await loadOfflineAdvisory();
        return NextResponse.json(
          { ok: true, advisory, externalEnabled: false },
          { headers: noStore },
        );
      }

      const rawCost = resolveRuntimeMaxCostRaw({
        dailySpendLimitUsd: controls.daily_spend_limit_usd,
      });
      const allowPaid =
        rawCost !== '0.0000' &&
        process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true' &&
        Number.isFinite(Number(controls.daily_spend_limit_usd)) &&
        Number(controls.daily_spend_limit_usd) > 0;

      const providers: Provider[] = [];

      const rows = await query<ProviderRow>(
        `SELECT * FROM public.ai_provider_configs
         WHERE enabled = true
         ORDER BY priority ASC, id ASC LIMIT 10`,
        [],
      );

      for (const row of rows.rows) {
        if (!externalAiEnabled()) break;

        try {
          const provider = buildRuntimeProvider(
            row,
            decryptApiKey(row.api_key_encrypted),
            rawCost,
            {
              enabled: externalAiEnabled,
              allowPaid,
              maxOutputTokens: controls.max_output_tokens,
              timeoutMs: controls.request_timeout_ms,
            },
          );

          if (provider) providers.push(provider);
        } catch (error) {
          console.error('[ai-provider-config unavailable]', {
            providerId: row.id,
            providerType: row.provider_type,
            errorType: error instanceof Error ? error.name : 'UnknownError',
          });
        }
      }

      const inspect = createDatabaseAdvisorySupervisor(providers);
      const advisory = await loadOfflineAdvisory(inspect);

      return NextResponse.json(
        { ok: true, advisory, externalEnabled: externalAiEnabled() },
        { headers: noStore },
      );
    }

    const parsed = providerSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Validation failed', issues: parsed.error.flatten() }, { status: 400, headers: noStore });
    }
    const data = parsed.data;

    if (!isAllowedProviderEndpoint(data.providerType, data.apiBaseUrl, process.env.SMARTEXIT_AI_ALLOWED_ORIGINS)) {
      return NextResponse.json({ error: 'API Base URL must be a valid HTTPS URL and not point to internal networks' }, { status: 400, headers: noStore });
    }
    if (data.enabled && (!data.modelName ||
        (data.providerType !== 'OLLAMA' && !data.apiKey))) {
      return NextResponse.json(
        { error: 'An enabled provider requires a configured model and API key; Ollama does not require a key.' },
        { status: 400, headers: noStore },
      );
    }
    if (data.enabled && data.dailyTokenLimit < data.maxOutputTokens) {
      return NextResponse.json(
        {
          error: 'Validation failed',
          issues: {
            fieldErrors: {
              dailyTokenLimit: [
                data.dailyTokenLimit === 0
                  ? `Daily token limit is 0 (0 blocks all requests). Set at least ${data.maxOutputTokens} tokens before enabling.`
                  : `Must be at least Maximum Output Tokens (${data.maxOutputTokens}) when enabled.`,
              ],
            },
            formErrors: [],
          },
        },
        { status: 400, headers: noStore },
      );
    }
    if (data.isFreeTier &&
        process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED !== 'true') {
      return NextResponse.json(
        { error: 'No-cost eligibility must be verified and authorized by the owner before it can be enabled.' },
        { status: 403, headers: noStore },
      );
    }

    const encKey = data.apiKey ? encryptApiKey(data.apiKey) : '';
    const last4 = data.apiKey ? keyLast4(data.apiKey) : '';

    const result = await query<{ id: number }>(
      `INSERT INTO public.ai_provider_configs
         (provider_name, provider_type, api_base_url, api_key_encrypted, api_key_last4,
          model_name, api_version, priority, enabled, is_free_tier,
          daily_request_limit, daily_token_limit, max_output_tokens,
          free_eligibility_verified, monthly_cost_limit_usd,
          timeout_ms, cooldown_ms, failures_before_open,
          created_by_user_id, updated_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19)
       RETURNING id`,
      [data.providerName, data.providerType, data.apiBaseUrl, encKey, last4,
       data.modelName, data.apiVersion ?? '', data.priority, data.enabled, data.isFreeTier,
       data.dailyRequestLimit, data.dailyTokenLimit, data.maxOutputTokens,
       data.isFreeTier && (data.providerType === 'OLLAMA' || data.monthlyCostLimitUsd === 0), data.monthlyCostLimitUsd, data.timeoutMs, data.cooldownMs,
       data.failuresBeforeOpen, admin.id],
    );
    const newId = normalizeProviderId(result.rows[0]!.id);
    await refreshModelCatalogAfterSave({
      providerId: newId,
      providerType: data.providerType,
      apiBaseUrl: data.apiBaseUrl,
      apiKey: data.apiKey ?? '',
      apiVersion: data.apiVersion ?? '',
      timeoutMs: data.timeoutMs,
      freeCompatible:
        data.providerType === 'OLLAMA'
        || (data.isFreeTier &&
            process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true' &&
            data.monthlyCostLimitUsd === 0),
    });

    // Audit log
    await query(
      `INSERT INTO public.ai_provider_audit_log (provider_id, admin_user_id, action, new_values)
       VALUES ($1, $2, 'CREATED', $3)`,
      [newId, admin.id, JSON.stringify({ ...data, apiKey: undefined, apiKeyConfigured: Boolean(data.apiKey) })],
    );

    return NextResponse.json({ ok: true, id: newId }, { headers: noStore });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-providers POST]', err);
    return NextResponse.json({ error: 'Failed to create provider' }, { status: 500, headers: noStore });
  }
}

/** PATCH — update an existing provider */
export async function PATCH(request: NextRequest) {
  try {
    const admin = await requireAdmin();
    if (!await validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });

    const body = await request.json() as unknown;
    const toggleSchema = z.object({
      id: providerIdInputSchema,
      action: z.literal('TOGGLE_ENABLED'),
      enabled: z.boolean(),
    }).strict();
    const toggleParsed = toggleSchema.safeParse(body);
    if (toggleParsed.success) {
      const { id, enabled } = toggleParsed.data;
      const current = await query<ProviderRow>(`SELECT * FROM public.ai_provider_configs WHERE id=$1`, [id]);
      const row = current.rows[0];
      if (!row) return NextResponse.json({ error: 'Provider not found' }, { status: 404, headers: noStore });

      if (enabled) {
        if (!row.model_name.trim()) {
          return NextResponse.json(
            { error: 'Configure a supported Model ID before enabling this provider.' },
            { status: 400, headers: noStore },
          );
        }
        if (row.provider_type !== 'OLLAMA' && !row.api_key_encrypted) {
          return NextResponse.json(
            { error: 'Save an API key before enabling this provider.' },
            { status: 400, headers: noStore },
          );
        }
        if (row.daily_token_limit < row.max_output_tokens) {
          return NextResponse.json(
            {
              error: row.daily_token_limit === 0
                ? `Daily token limit is 0 (0 blocks all requests). Edit the provider to set at least ${row.max_output_tokens} tokens first.`
                : `Daily token limit (${row.daily_token_limit}) must be at least Max Output Tokens (${row.max_output_tokens}) before enabling.`,
            },
            { status: 400, headers: noStore },
          );
        }
        if (row.is_free_tier && process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED !== 'true') {
          return NextResponse.json(
            { error: 'No-cost eligibility must be verified and authorized by the owner before it can be enabled.' },
            { status: 403, headers: noStore },
          );
        }
      }

      await query(
        `UPDATE public.ai_provider_configs
            SET enabled=$1, updated_at=NOW(), updated_by_user_id=$2
          WHERE id=$3`,
        [enabled, admin.id, id],
      );
      await query(
        `INSERT INTO public.ai_provider_audit_log (provider_id, admin_user_id, action, previous_values, new_values)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          id,
          admin.id,
          enabled ? 'ENABLED' : 'DISABLED',
          JSON.stringify(sanitizeProviderForResponse(row)),
          JSON.stringify({ enabled }),
        ],
      );
      return NextResponse.json({ ok: true, id, enabled }, { headers: noStore });
    }

    const updateSchema = providerSchema.extend({
      id: providerIdInputSchema,
      removeApiKey: z.boolean().optional(),
    });
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Validation failed', issues: parsed.error.flatten() }, { status: 400, headers: noStore });
    }
    const data = parsed.data;

    if (!isAllowedProviderEndpoint(data.providerType, data.apiBaseUrl, process.env.SMARTEXIT_AI_ALLOWED_ORIGINS)) {
      return NextResponse.json({ error: 'API Base URL must be a valid HTTPS URL' }, { status: 400, headers: noStore });
    }
    if (data.enabled && !data.modelName) {
      return NextResponse.json(
        { error: 'An enabled provider requires a configured model.' },
        { status: 400, headers: noStore },
      );
    }
    if (data.enabled && data.dailyTokenLimit < data.maxOutputTokens) {
      return NextResponse.json(
        {
          error: 'Validation failed',
          issues: {
            fieldErrors: {
              dailyTokenLimit: [
                data.dailyTokenLimit === 0
                  ? `Daily token limit is 0 (0 blocks all requests). Set at least ${data.maxOutputTokens} tokens before enabling.`
                  : `Must be at least Maximum Output Tokens (${data.maxOutputTokens}) when enabled.`,
              ],
            },
            formErrors: [],
          },
        },
        { status: 400, headers: noStore },
      );
    }
    if (data.isFreeTier &&
        process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED !== 'true') {
      return NextResponse.json(
        { error: 'No-cost eligibility must be verified and authorized by the owner before it can be enabled.' },
        { status: 403, headers: noStore },
      );
    }

    // Fetch current for audit log
    const current = await query<ProviderRow>(`SELECT * FROM public.ai_provider_configs WHERE id=$1`, [data.id]);
    if (!current.rows.length) return NextResponse.json({ error: 'Provider not found' }, { status: 404, headers: noStore });

    // Only update key if a new key was provided
    const hasNewKey = Boolean(data.apiKey);
    const removeApiKey = data.removeApiKey === true;
    if (hasNewKey && removeApiKey) {
      return NextResponse.json(
        { error: 'Provide a replacement key or remove the existing key, not both.' },
        { status: 400, headers: noStore },
      );
    }
    if (removeApiKey && data.enabled && data.providerType !== 'OLLAMA') {
      return NextResponse.json(
        { error: 'Disable the provider before removing its API key.' },
        { status: 400, headers: noStore },
      );
    }
    if (data.enabled && data.providerType !== 'OLLAMA' &&
        !removeApiKey && !hasNewKey && !current.rows[0]!.api_key_encrypted) {
      return NextResponse.json(
        { error: 'An enabled provider requires an API key.' },
        { status: 400, headers: noStore },
      );
    }
    if (current.rows[0]!.api_key_encrypted && !hasNewKey && !removeApiKey &&
        requiresNewProviderKey(
          current.rows[0]!.provider_type,
          current.rows[0]!.api_base_url,
          data.providerType,
          data.apiBaseUrl,
        )) {
      return NextResponse.json(
        { error: 'Changing provider origin or type requires a replacement API key' },
        { status: 400, headers: noStore },
      );
    }
    const encKey = removeApiKey
      ? ''
      : hasNewKey
        ? encryptApiKey(data.apiKey!)
        : current.rows[0]!.api_key_encrypted;
    const last4 = removeApiKey
      ? ''
      : hasNewKey
        ? keyLast4(data.apiKey!)
        : current.rows[0]!.api_key_last4;

    await query(
      `UPDATE public.ai_provider_configs SET
         provider_name=$1, provider_type=$2, api_base_url=$3,
         api_key_encrypted=$4, api_key_last4=$5, model_name=$6,
         api_version=$7, priority=$8, enabled=$9, is_free_tier=$10,
         daily_request_limit=$11, daily_token_limit=$12,
         max_output_tokens=$13, free_eligibility_verified=$14,
         monthly_cost_limit_usd=$15, timeout_ms=$16, cooldown_ms=$17,
         failures_before_open=$18, updated_at=NOW(),
         updated_by_user_id=$19
       WHERE id=$20`,
      [data.providerName, data.providerType, data.apiBaseUrl, encKey, last4,
       data.modelName, data.apiVersion ?? '', data.priority, data.enabled, data.isFreeTier,
       data.dailyRequestLimit, data.dailyTokenLimit, data.maxOutputTokens,
       data.isFreeTier && (data.providerType === 'OLLAMA' || data.monthlyCostLimitUsd === 0), data.monthlyCostLimitUsd, data.timeoutMs, data.cooldownMs,
       data.failuresBeforeOpen, admin.id, data.id],
    );
    let refreshedApiKey = data.apiKey ?? '';
    if (!refreshedApiKey && encKey) {
      try {
        refreshedApiKey = decryptApiKey(encKey);
      } catch {
        refreshedApiKey = '';
      }
    }
    await refreshModelCatalogAfterSave({
      providerId: normalizeProviderId(data.id),
      providerType: data.providerType,
      apiBaseUrl: data.apiBaseUrl,
      apiKey: refreshedApiKey,
      apiVersion: data.apiVersion ?? '',
      timeoutMs: data.timeoutMs,
      freeCompatible:
        data.providerType === 'OLLAMA'
        || (data.isFreeTier &&
            process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true' &&
            data.monthlyCostLimitUsd === 0),
    });

    await query(
      `INSERT INTO public.ai_provider_audit_log (provider_id, admin_user_id, action, previous_values, new_values)
       VALUES ($1, $2, $3, $4, $5)`,
      [data.id, admin.id, removeApiKey ? 'KEY_REMOVED' : hasNewKey ? 'KEY_REPLACED' : 'UPDATED',
       JSON.stringify(sanitizeProviderForResponse(current.rows[0]!)),
      JSON.stringify({
        ...data,
        apiKey: undefined,
        apiKeyReplaced: hasNewKey,
        apiKeyRemoved: removeApiKey,
      })],
    );

    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-providers PATCH]', err);
    return NextResponse.json({ error: 'Failed to update provider' }, { status: 500, headers: noStore });
  }
}

/** DELETE — remove a provider config */
export async function DELETE(request: NextRequest) {
  try {
    const admin = await requireAdmin();

    if (!await validCsrf(request)) {
      return NextResponse.json(
        { error: 'Invalid CSRF' },
        { status: 403, headers: noStore },
      );
    }

    let id: number;

    try {
      id = normalizeProviderId(
        request.nextUrl.searchParams.get('id'),
      );
    } catch {
      return NextResponse.json(
        { error: 'Invalid provider identity' },
        { status: 400, headers: noStore },
      );
    }

    const db = await pool().connect();
    let discard = false;

    try {
      await db.query('BEGIN');
      await db.query("SET LOCAL lock_timeout = '3s'");

      const current = await db.query<ProviderRow>(
        'SELECT * FROM public.ai_provider_configs WHERE id=$1 FOR UPDATE',
        [id],
      );

      const row = current.rows[0];

      if (!row) {
        await db.query('ROLLBACK');

        return NextResponse.json(
          { error: 'Provider not found' },
          { status: 404, headers: noStore },
        );
      }

      if (row.enabled) {
        await db.query(
          `UPDATE public.ai_provider_configs
           SET enabled=false,
               updated_at=NOW(),
               updated_by_user_id=$2
           WHERE id=$1`,
          [id, admin.id],
        );

        await db.query(
          `INSERT INTO public.ai_provider_audit_log
             (provider_id, admin_user_id, action,
              previous_values, new_values)
           VALUES ($1,$2,'DISABLED',$3::jsonb,$4::jsonb)`,
          [
            id,
            admin.id,
            JSON.stringify(
              sanitizeProviderForResponse(row),
            ),
            JSON.stringify({ enabled: false }),
          ],
        );
      }

      await db.query('COMMIT');

      return NextResponse.json(
        {
          ok: true,
          disabled: true,
          historyPreserved: true,
        },
        { headers: noStore },
      );
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {
        discard = true;
      });

      throw error;
    } finally {
      db.release(discard);
    }
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json(
        { error: 'Admin only' },
        { status: 403, headers: noStore },
      );
    }

    return NextResponse.json(
      { error: 'Failed to disable provider' },
      { status: 500, headers: noStore },
    );
  }
}
