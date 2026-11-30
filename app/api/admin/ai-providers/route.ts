import { createDatabaseAdvisorySupervisor } from '../../../../lib/ai/database-supervisor';
import { externalAiEnabled } from '../../../../lib/ai/database-runtime';
import { buildRuntimeProvider } from '../../../../lib/ai/provider-runtime-factory';
import type { Provider } from '../../../../lib/ai/gateway';

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { normalizeProviderId } from '../../../../lib/ai/provider-id';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { pool, query } from '../../../../lib/db';
import { validCsrf } from '../../../../lib/http';
import { encryptApiKey, decryptApiKey, keyLast4 } from '../../../../lib/ai/key-encryption';
import { createAdvisorySupervisor } from '../../../../lib/ai/supervisor';
import { isAllowedProviderEndpoint, requiresNewProviderKey } from '../../../../lib/ai/provider-security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const PROVIDER_TYPES = ['OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER', 'OLLAMA', 'CUSTOM'] as const;

const providerSchema = z.object({
  providerName:         z.string().trim().min(1).max(60),
  providerType:         z.enum(PROVIDER_TYPES),
  apiBaseUrl:           z.string().url().max(500),
  apiKey:               z.string().max(500).optional(), // empty = keep existing
  modelName:            z.string().trim().min(1).max(80),
  apiVersion:           z.string().max(20).optional(),
  priority:             z.number().int().min(1).max(100),
  enabled:              z.boolean(),
  isFreeTier:           z.boolean(),
  dailyRequestLimit:    z.number().int().min(1).max(10_000),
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
  daily_request_limit: number;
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
  estimated_cost_usd: string;
  last_error: string | null;
  last_ok_at: string | null;
  last_error_at: string | null;
};

function sanitizeProviderForResponse(row: ProviderRow) {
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
    isFreeTier: row.is_free_tier,
    dailyRequestLimit: row.daily_request_limit,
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

    const providers = await query<ProviderRow>(
      `SELECT * FROM public.ai_provider_configs ORDER BY priority ASC, id ASC`,
      [],
    );

    const usage = await query<UsageRow>(
      `SELECT provider_id,
              SUM(requests_total)::int AS requests_total,
              SUM(requests_ok)::int AS requests_ok,
              SUM(requests_failed)::int AS requests_failed,
              SUM(estimated_cost_usd) AS estimated_cost_usd,
              (ARRAY_AGG(last_error ORDER BY last_error_at DESC, period_hour DESC)
                 FILTER (WHERE last_error_at IS NOT NULL))[1] AS last_error,
              MAX(last_ok_at) AS last_ok_at,
              MAX(last_error_at) AS last_error_at
         FROM public.ai_provider_usage
        WHERE period_hour >= NOW() - INTERVAL '30 days'
        GROUP BY provider_id`,
      [],
    );

    const usageMap = new Map(usage.rows.map((u) => [normalizeProviderId(u.provider_id), u]));

    const data = providers.rows.map((row) => {
      const u = usageMap.get(normalizeProviderId(row.id));
      return {
        ...sanitizeProviderForResponse(row),
        usage: u ? {
          requestsTotal: u.requests_total,
          requestsOk: u.requests_ok,
          requestsFailed: u.requests_failed,
          estimatedCostUsd: parseFloat(u.estimated_cost_usd),
          lastError: u.last_error,
          lastOkAt: u.last_ok_at,
          lastErrorAt: u.last_error_at,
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
  ]);
  const explanations = results.flatMap(
    result => result.explanation ? [result.explanation] : [],
  );

  return {
    mode: explanations.length ? 'AI_ASSISTED' : 'OFFLINE',
    sampled: row.closed,
    findings: results.flatMap(({ findings }) => findings),
    explanations,
  };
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

      const rawCost =
        process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD ?? '';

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
            { enabled: externalAiEnabled },
          );

          if (provider) providers.push(provider);
        } catch {
          // Invalid provider configuration remains unavailable.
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

    // Validate URL for safety
    if (!isAllowedProviderEndpoint(data.providerType, data.apiBaseUrl, process.env.SMARTEXIT_AI_ALLOWED_ORIGINS)) {
      return NextResponse.json({ error: 'API Base URL must be a valid HTTPS URL and not point to internal networks' }, { status: 400, headers: noStore });
    }

    const encKey = data.apiKey ? encryptApiKey(data.apiKey) : '';
    const last4 = data.apiKey ? keyLast4(data.apiKey) : '';

    const result = await query<{ id: number }>(
      `INSERT INTO public.ai_provider_configs
         (provider_name, provider_type, api_base_url, api_key_encrypted, api_key_last4,
          model_name, api_version, priority, enabled, is_free_tier,
          daily_request_limit, monthly_cost_limit_usd, timeout_ms, cooldown_ms,
          failures_before_open, created_by_user_id, updated_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)
       RETURNING id`,
      [data.providerName, data.providerType, data.apiBaseUrl, encKey, last4,
       data.modelName, data.apiVersion ?? '', data.priority, data.enabled, data.isFreeTier,
       data.dailyRequestLimit, data.monthlyCostLimitUsd, data.timeoutMs, data.cooldownMs,
       data.failuresBeforeOpen, admin.id],
    );
    const newId = normalizeProviderId(result.rows[0]!.id);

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
    const updateSchema = providerSchema.extend({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Validation failed', issues: parsed.error.flatten() }, { status: 400, headers: noStore });
    }
    const data = parsed.data;

    if (!isAllowedProviderEndpoint(data.providerType, data.apiBaseUrl, process.env.SMARTEXIT_AI_ALLOWED_ORIGINS)) {
      return NextResponse.json({ error: 'API Base URL must be a valid HTTPS URL' }, { status: 400, headers: noStore });
    }

    // Fetch current for audit log
    const current = await query<ProviderRow>(`SELECT * FROM public.ai_provider_configs WHERE id=$1`, [data.id]);
    if (!current.rows.length) return NextResponse.json({ error: 'Provider not found' }, { status: 404, headers: noStore });

    // Only update key if a new key was provided
    const hasNewKey = Boolean(data.apiKey);
    if (current.rows[0]!.api_key_encrypted && !hasNewKey &&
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
    const encKey = hasNewKey ? encryptApiKey(data.apiKey!) : current.rows[0]!.api_key_encrypted;
    const last4 = hasNewKey ? keyLast4(data.apiKey!) : current.rows[0]!.api_key_last4;

    await query(
      `UPDATE public.ai_provider_configs SET
         provider_name=$1, provider_type=$2, api_base_url=$3,
         api_key_encrypted=$4, api_key_last4=$5, model_name=$6,
         api_version=$7, priority=$8, enabled=$9, is_free_tier=$10,
         daily_request_limit=$11, monthly_cost_limit_usd=$12,
         timeout_ms=$13, cooldown_ms=$14, failures_before_open=$15,
         updated_at=NOW(), updated_by_user_id=$16
       WHERE id=$17`,
      [data.providerName, data.providerType, data.apiBaseUrl, encKey, last4,
       data.modelName, data.apiVersion ?? '', data.priority, data.enabled, data.isFreeTier,
       data.dailyRequestLimit, data.monthlyCostLimitUsd, data.timeoutMs, data.cooldownMs,
       data.failuresBeforeOpen, admin.id, data.id],
    );

    await query(
      `INSERT INTO public.ai_provider_audit_log (provider_id, admin_user_id, action, previous_values, new_values)
       VALUES ($1, $2, $3, $4, $5)`,
      [data.id, admin.id, hasNewKey ? 'KEY_REPLACED' : 'UPDATED',
       JSON.stringify(sanitizeProviderForResponse(current.rows[0]!)),
       JSON.stringify({ ...data, apiKey: undefined, apiKeyReplaced: hasNewKey })],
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
