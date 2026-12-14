import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../../lib/http';
import { normalizeProviderId, providerIdInputSchema } from '../../../../lib/ai/provider-id';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const settingsSchema = z.object({
  emergencyStop: z.boolean(),
  externalCallsEnabled: z.boolean(),
  executionMode: z.enum([
    'SINGLE_PROVIDER',
    'AUTOMATIC_FAILOVER',
    'MULTI_AI_CONSENSUS',
  ]),
  primaryProviderId: providerIdInputSchema.nullable(),
  dailyRequestLimit: z.number().int().min(0).max(100_000),
  dailyTokenLimit: z.number().int().min(0).max(10_000_000),
  dailySpendLimitUsd: z.number().min(0).max(1000),
  maxOutputTokens: z.number().int().min(1).max(8192),
  requestTimeoutMs: z.number().int().min(1000).max(60_000),
  responseCacheTtlSeconds: z.number().int().min(0).max(3600),
}).strict();

type SettingsRow = {
  singleton_id: boolean;
  emergency_stop: boolean;
  external_calls_enabled: boolean;
  execution_mode: string;
  primary_provider_id: number | null;
  daily_request_limit: number;
  daily_token_limit: number;
  daily_spend_limit_usd: string;
  max_output_tokens: number;
  request_timeout_ms: number;
  response_cache_ttl_seconds: number;
  updated_at: string;
};

function present(row: SettingsRow) {
  return {
    emergencyStop: row.emergency_stop,
    externalCallsEnabled: row.external_calls_enabled,
    executionMode: row.execution_mode,
    primaryProviderId: row.primary_provider_id !== null && row.primary_provider_id !== undefined
      ? normalizeProviderId(row.primary_provider_id)
      : null,
    dailyRequestLimit: row.daily_request_limit,
    dailyTokenLimit: row.daily_token_limit,
    dailySpendLimitUsd: Number(row.daily_spend_limit_usd),
    maxOutputTokens: row.max_output_tokens,
    requestTimeoutMs: row.request_timeout_ms,
    responseCacheTtlSeconds: row.response_cache_ttl_seconds,
    updatedAt: row.updated_at,
    environmentCallsEnabled:
      process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
    paidCallsAuthorized:
      process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true',
    freeUseAuthorized:
      process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
  };
}

export async function GET() {
  try {
    await requireAdmin();
    const result = await query<SettingsRow>(
      `SELECT * FROM public.ai_supervisor_settings
       WHERE singleton_id = TRUE`,
    );
    const row = result.rows[0];
    if (!row) {
      return NextResponse.json(
        { error: 'AI supervisor settings are unavailable.' },
        { status: 503, headers: noStore },
      );
    }
    return NextResponse.json({ settings: present(row) }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: 'Admin only' },
        { status: 403, headers: noStore },
      );
    }
    console.error('[ai-supervisor GET]', error);
    return NextResponse.json(
      { error: 'Failed to load AI supervisor settings.' },
      { status: 500, headers: noStore },
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const admin = await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json(
        { error: 'Invalid CSRF' },
        { status: 403, headers: noStore },
      );
    }
    const parsed = settingsSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', issues: parsed.error.flatten() },
        { status: 400, headers: noStore },
      );
    }
    const data = parsed.data;

    if (data.externalCallsEnabled &&
        process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
      return NextResponse.json(
        { error: 'The deployment-level external AI gate is disabled.' },
        { status: 403, headers: noStore },
      );
    }
    if (data.dailySpendLimitUsd > 0 &&
        process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED !== 'true') {
      return NextResponse.json(
        { error: 'Paid API calls require explicit owner authorization.' },
        { status: 403, headers: noStore },
      );
    }
    if (data.externalCallsEnabled &&
        (data.dailyRequestLimit < 1 || data.dailyTokenLimit < 1)) {
      return NextResponse.json(
        { error: 'Daily request limit and daily token limit must both be positive (0 blocks all requests) when external calls are enabled.' },
        { status: 400, headers: noStore },
      );
    }
    if (data.executionMode === 'SINGLE_PROVIDER' &&
        data.primaryProviderId === null) {
      return NextResponse.json(
        { error: 'Single Provider mode requires a primary provider.' },
        { status: 400, headers: noStore },
      );
    }
    if (data.externalCallsEnabled && data.dailySpendLimitUsd === 0 &&
        process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED !== 'true') {
      return NextResponse.json(
        { error: 'Zero-spend API calls require verified no-cost eligibility and owner authorization.' },
        { status: 403, headers: noStore },
      );
    }

    const db = await pool().connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      await db.query("SET LOCAL lock_timeout = '3s'");
      await db.query("SET LOCAL statement_timeout = '5s'");
      const current = await db.query<SettingsRow>(
        `SELECT * FROM public.ai_supervisor_settings
         WHERE singleton_id = TRUE FOR UPDATE`,
      );
      const previous = current.rows[0];
      if (!previous) throw new Error('AI supervisor settings are unavailable.');

      if (data.primaryProviderId !== null) {
        const provider = await db.query<{ id: number; enabled: boolean }>(
          `SELECT id, enabled FROM public.ai_provider_configs
           WHERE id = $1 FOR SHARE`,
          [data.primaryProviderId],
        );
        if (!provider.rows[0]?.enabled) {
          await db.query('ROLLBACK');
          return NextResponse.json(
            { error: 'Primary provider must exist and be enabled.' },
            { status: 400, headers: noStore },
          );
        }
      }

      if (data.externalCallsEnabled && data.dailySpendLimitUsd === 0) {
        const freeProvider = await db.query<{ available: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM public.ai_provider_configs
             WHERE enabled = TRUE
               AND (
                 provider_type = 'OLLAMA'
                 OR (
                   is_free_tier = TRUE
                   AND free_eligibility_verified = TRUE
                   AND monthly_cost_limit_usd = 0
                 )
               )
           ) AS available`,
        );
        if (!freeProvider.rows[0]?.available) {
          await db.query('ROLLBACK');
          return NextResponse.json(
            { error: 'No enabled provider has owner-verified no-cost eligibility.' },
            { status: 400, headers: noStore },
          );
        }
      }

      if (data.externalCallsEnabled) {
        const configuredProvider = await db.query<{ available: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM public.ai_provider_configs
             WHERE enabled = TRUE
               AND length(trim(model_name)) > 0
               AND daily_token_limit >= max_output_tokens
               AND (
                 provider_type = 'OLLAMA'
                 OR api_key_encrypted <> ''
               )
           ) AS available`,
        );
        if (!configuredProvider.rows[0]?.available) {
          await db.query('ROLLBACK');
          return NextResponse.json(
            { error: 'Enable and configure a provider with a model and sufficient token quota before dispatch.' },
            { status: 400, headers: noStore },
          );
        }
      }

      const result = await db.query<SettingsRow>(
        `UPDATE public.ai_supervisor_settings SET
           emergency_stop = $1,
           external_calls_enabled = $2,
           execution_mode = $3,
           primary_provider_id = $4,
           daily_request_limit = $5,
           daily_token_limit = $6,
           daily_spend_limit_usd = $7,
           max_output_tokens = $8,
           request_timeout_ms = $9,
           response_cache_ttl_seconds = $10,
           updated_by_user_id = $11,
           updated_at = NOW()
         WHERE singleton_id = TRUE
         RETURNING *`,
        [
          data.emergencyStop,
          data.externalCallsEnabled,
          data.executionMode,
          data.primaryProviderId,
          data.dailyRequestLimit,
          data.dailyTokenLimit,
          data.dailySpendLimitUsd,
          data.maxOutputTokens,
          data.requestTimeoutMs,
          data.responseCacheTtlSeconds,
          admin.id,
        ],
      );
      await db.query(
        `INSERT INTO public.ai_provider_audit_log
           (provider_id, admin_user_id, action, previous_values, new_values)
         VALUES (NULL, $1, 'GLOBAL_SETTINGS_UPDATED', $2::jsonb, $3::jsonb)`,
        [admin.id, JSON.stringify(present(previous)), JSON.stringify(data)],
      );
      await db.query('COMMIT');
      const row = result.rows[0];
      if (!row) throw new Error('AI supervisor settings update returned no row.');
      return NextResponse.json({ settings: present(row) }, { headers: noStore });
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {
        discard = true;
      });
      throw error;
    } finally {
      db.release(discard);
    }
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: 'Admin only' },
        { status: 403, headers: noStore },
      );
    }
    console.error('[ai-supervisor PATCH]', error);
    return NextResponse.json(
      { error: 'Failed to save AI supervisor settings.' },
      { status: 500, headers: noStore },
    );
  }
}
