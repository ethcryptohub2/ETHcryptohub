import { pool } from '../db';
import { isAiDispatchAllowed } from './dispatch-policy';

export type BudgetReservationResult =
  | { ok: true; periodHour: Date }
  | { ok: false; status: string; message: string; httpStatus: number };

export function providerFailureCooldownMs(errorCode: string | null): number {
  if (!errorCode) return 0;
  if (errorCode.startsWith('CREDITS_EXHAUSTED') ||
      errorCode.startsWith('QUOTA_EXCEEDED') ||
      errorCode.startsWith('RATE_LIMIT')) {
    return 60 * 60 * 1000;
  }
  if (errorCode.startsWith('REGIONAL_RESTRICTION')) {
    return 6 * 60 * 60 * 1000;
  }
  if (errorCode.startsWith('AUTHENTICATION') ||
      errorCode.startsWith('ACCESS_DENIED') ||
      errorCode.startsWith('MODEL_ACCESS')) {
    return 15 * 60 * 1000;
  }
  if (errorCode.startsWith('NETWORK') ||
      errorCode.startsWith('TIMEOUT') ||
      errorCode.startsWith('INVALID_OUTPUT') ||
      errorCode.startsWith('PROVIDER')) {
    return 60 * 1000;
  }
  return 0;
}

export function isProviderCooldownActive(input: {
  lastErrorCode: string | null;
  lastErrorAt: Date | string | null;
  lastOkAt: Date | string | null;
  providerUpdatedAt: Date | string | null;
  bypassConfigCooldownOnEdit?: boolean;
  nowMs?: number;
}): boolean {
  const failureCooldownMs = providerFailureCooldownMs(input.lastErrorCode);
  if (failureCooldownMs <= 0) return false;

  const lastErrorAt = input.lastErrorAt instanceof Date
    ? input.lastErrorAt.getTime()
    : Date.parse(String(input.lastErrorAt ?? ''));
  if (!Number.isFinite(lastErrorAt)) return false;

  const lastOkAt = input.lastOkAt instanceof Date
    ? input.lastOkAt.getTime()
    : Date.parse(String(input.lastOkAt ?? ''));
  if (Number.isFinite(lastOkAt) && lastOkAt >= lastErrorAt) {
    return false;
  }

  const updatedAtMs = input.providerUpdatedAt instanceof Date
    ? input.providerUpdatedAt.getTime()
    : Date.parse(String(input.providerUpdatedAt ?? ''));
  const isHardCreditError = Boolean(
    input.lastErrorCode && input.lastErrorCode.startsWith('CREDITS_EXHAUSTED'),
  );
  const editedAfterFailure = Boolean(
    input.bypassConfigCooldownOnEdit &&
    !isHardCreditError &&
    Number.isFinite(updatedAtMs) &&
    updatedAtMs > lastErrorAt,
  );
  if (editedAfterFailure) return false;

  const nowMs = input.nowMs ?? Date.now();
  return nowMs - lastErrorAt < failureCooldownMs;
}

export async function reserveProviderBudgetDetailed(
  providerId: number,
  raw: string,
  options: { bypassConfigCooldownOnEdit?: boolean } = {},
): Promise<BudgetReservationResult> {
  if (!Number.isSafeInteger(providerId) || providerId < 1) {
    return { ok: false, status: 'INVALID_PROVIDER', message: 'Invalid provider ID.', httpStatus: 400 };
  }
  if (!/^\d{1,4}\.\d{4}$/.test(raw)) {
    return {
      ok: false,
      status: 'BUDGET_UNAVAILABLE',
      message: 'Test/runtime cost limit is not configured cleanly on the server.',
      httpStatus: 403,
    };
  }
  const cost = Number(raw);
  if (!Number.isFinite(cost) || cost < 0) {
    return { ok: false, status: 'BUDGET_UNAVAILABLE', message: 'Invalid estimated cost cap.', httpStatus: 403 };
  }
  const db = await pool().connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    await db.query("SET LOCAL statement_timeout = '5s'");
    const config = await db.query<{
      id: number;
      provider_type: string;
      enabled: boolean;
      is_free_tier: boolean;
      free_eligibility_verified: boolean;
      daily_request_limit: number;
      daily_token_limit: number;
      max_output_tokens: number;
      monthly_cost_limit_usd: string;
      updated_at: Date | string;
    }>(
      `SELECT id, provider_type, enabled, is_free_tier, free_eligibility_verified,
              daily_request_limit, daily_token_limit, max_output_tokens, monthly_cost_limit_usd,
              updated_at
         FROM public.ai_provider_configs
        WHERE id = $1 FOR UPDATE`,
      [providerId],
    );
    const provider = config.rows[0];
    const controls = await db.query<{
      emergency_stop: boolean;
      external_calls_enabled: boolean;
      daily_request_limit: number;
      daily_token_limit: number;
      daily_spend_limit_usd: string;
      max_output_tokens: number;
    }>(
      `SELECT emergency_stop, external_calls_enabled,
              daily_request_limit, daily_token_limit,
              daily_spend_limit_usd, max_output_tokens
         FROM public.ai_supervisor_settings
        WHERE singleton_id = TRUE FOR UPDATE`,
    );
    const settings = controls.rows[0];

    if (!provider) {
      await db.query('ROLLBACK');
      return { ok: false, status: 'NOT_FOUND', message: 'Provider not found.', httpStatus: 404 };
    }
    if (!provider.enabled) {
      await db.query('ROLLBACK');
      return { ok: false, status: 'PROVIDER_DISABLED', message: 'Enable the provider before testing it.', httpStatus: 409 };
    }
    if (!settings) {
      await db.query('ROLLBACK');
      return { ok: false, status: 'DISPATCH_BLOCKED', message: 'Global AI supervisor settings are unavailable.', httpStatus: 503 };
    }

    const recentFailure = await db.query<{
      last_error: string | null;
      last_error_at: Date | string | null;
      last_ok_at: Date | string | null;
    }>(
      `SELECT
         (ARRAY_AGG(last_error ORDER BY last_error_at DESC, period_hour DESC)
            FILTER (WHERE last_error_at IS NOT NULL))[1] AS last_error,
         MAX(last_error_at) AS last_error_at,
         MAX(last_ok_at) AS last_ok_at
         FROM public.ai_provider_usage
        WHERE provider_id = $1`,
      [providerId],
    );
    const previousFailure = recentFailure.rows[0];
    if (
      isProviderCooldownActive({
        lastErrorCode: previousFailure?.last_error ?? null,
        lastErrorAt: previousFailure?.last_error_at ?? null,
        lastOkAt: previousFailure?.last_ok_at ?? null,
        providerUpdatedAt: provider.updated_at,
        bypassConfigCooldownOnEdit: options.bypassConfigCooldownOnEdit,
      })
    ) {
      await db.query('ROLLBACK');
      return {
        ok: false,
        status: 'PROVIDER_COOLDOWN',
        message: 'Provider is in cooldown after a recent failure; automatic failover may use another provider.',
        httpStatus: 429,
      };
    }

    const hasZeroMonthlyCap =
      provider.monthly_cost_limit_usd !== '' &&
      provider.monthly_cost_limit_usd !== null &&
      provider.monthly_cost_limit_usd !== undefined &&
      Number(provider.monthly_cost_limit_usd) === 0;
    const freeVerified =
      provider.provider_type === 'OLLAMA' ||
      (provider.is_free_tier &&
        provider.free_eligibility_verified &&
        hasZeroMonthlyCap);
    const allowed = isAiDispatchAllowed({
      settings,
      environmentEnabled: process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
      estimatedRequestCostUsd: cost,
      freeEligibilityVerified: freeVerified,
      freeUseAuthorized: process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
      paidCallsAuthorized: process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true',
    });

    if (!allowed) {
      await db.query('ROLLBACK');
      if (settings.emergency_stop) {
        return { ok: false, status: 'DISPATCH_BLOCKED', message: 'Emergency Stop is active in Global AI Controls.', httpStatus: 403 };
      }
      if (!settings.external_calls_enabled) {
        return { ok: false, status: 'DISPATCH_BLOCKED', message: 'Enable external provider calls in Global AI Controls first.', httpStatus: 403 };
      }
      if (settings.daily_request_limit < 1 || settings.daily_token_limit < 1) {
        return {
          ok: false,
          status: 'QUOTA_EXHAUSTED',
          message: 'Global AI Controls daily request or token limit is 0 (0 blocks all requests).',
          httpStatus: 429,
        };
      }
      if (cost === 0 && !freeVerified) {
        return {
          ok: false,
          status: 'DISPATCH_BLOCKED',
          message: 'Provider is not marked with verified free-tier eligibility.',
          httpStatus: 403,
        };
      }
      if (cost > 0 && process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED !== 'true') {
        return {
          ok: false,
          status: 'DISPATCH_BLOCKED',
          message: 'Paid API usage is not authorized by owner. Use an owner-verified free provider or authorize paid calls.',
          httpStatus: 403,
        };
      }
      return {
        ok: false,
        status: 'BUDGET_UNAVAILABLE',
        message: 'Global daily spend limit or authorization gates block this request.',
        httpStatus: 403,
      };
    }

    if (provider.daily_token_limit < provider.max_output_tokens) {
      await db.query('ROLLBACK');
      return {
        ok: false,
        status: 'QUOTA_EXHAUSTED',
        message: provider.daily_token_limit === 0
          ? `Provider daily token limit is 0 (0 blocks requests). Set it to at least ${provider.max_output_tokens}.`
          : `Provider daily token limit (${provider.daily_token_limit}) is below max output tokens (${provider.max_output_tokens}).`,
        httpStatus: 429,
      };
    }

    const usage = await db.query<{
      provider_requests: number;
      total_requests: number;
      total_cost: string;
    }>(
      `SELECT
         COALESCE(SUM(requests_total) FILTER (WHERE provider_id = $1), 0)::int
           AS provider_requests,
         COALESCE(SUM(requests_total), 0)::int AS total_requests,
         COALESCE(SUM(estimated_cost_usd), 0)::text AS total_cost
       FROM public.ai_provider_usage
       WHERE period_hour >= date_trunc('day', clock_timestamp(), 'UTC')`,
      [providerId],
    );
    const currentUsage = usage.rows[0];
    if (!currentUsage ||
        currentUsage.total_requests >= settings.daily_request_limit ||
        (currentUsage.total_requests + 1) * settings.max_output_tokens >
          settings.daily_token_limit ||
        (currentUsage.provider_requests + 1) * provider.max_output_tokens >
          provider.daily_token_limit ||
        Number(currentUsage.total_cost) + cost >
          Number(settings.daily_spend_limit_usd)) {
      await db.query('ROLLBACK');
      return {
        ok: false,
        status: 'QUOTA_EXHAUSTED',
        message: 'Daily request, token, or spend quota has been reached for today.',
        httpStatus: 429,
      };
    }

    const result = await db.query<{ period_hour: Date }>(
      `WITH budget_clock AS (
         SELECT clock_timestamp() AS current_time
       )
       INSERT INTO public.ai_provider_usage (provider_id, period_hour, requests_total, estimated_cost_usd)
       SELECT c.id, date_trunc('hour', bc.current_time, 'UTC'), 1, $2::numeric
       FROM public.ai_provider_configs c CROSS JOIN budget_clock bc
       WHERE c.id = $1 AND c.enabled
         AND c.daily_request_limit > (
           SELECT COALESCE(SUM(requests_total), 0) FROM public.ai_provider_usage
           WHERE provider_id = c.id AND period_hour >= date_trunc('day', bc.current_time, 'UTC')
         )
         AND c.monthly_cost_limit_usd >= $2::numeric + (
           SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM public.ai_provider_usage
           WHERE provider_id = c.id AND period_hour >= date_trunc('month', bc.current_time, 'UTC')
         )
       ON CONFLICT (provider_id, period_hour) DO UPDATE SET
         requests_total = ai_provider_usage.requests_total + 1,
         estimated_cost_usd = ai_provider_usage.estimated_cost_usd + EXCLUDED.estimated_cost_usd
       RETURNING period_hour`,
      [providerId, raw],
    );
    if (!result.rows[0]?.period_hour) {
      await db.query('ROLLBACK');
      return {
        ok: false,
        status: 'QUOTA_EXHAUSTED',
        message: 'Provider daily request limit or monthly spend cap is exhausted.',
        httpStatus: 429,
      };
    }
    await db.query('COMMIT');
    return { ok: true, periodHour: result.rows[0].period_hour };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    db.release(discard);
  }
}

export async function reserveProviderBudget(providerId: number, raw: string) {
  const res = await reserveProviderBudgetDetailed(providerId, raw);
  return res.ok ? res.periodHour : null;
}

export async function reserveProviderTest(
  providerId: number,
  effectiveCostRaw?: string,
) {
  return reserveProviderBudget(
    providerId,
    effectiveCostRaw ?? process.env.SMARTEXIT_AI_TEST_MAX_COST_USD ?? '',
  );
}

export async function reserveProviderTestWithReason(
  providerId: number,
  effectiveCostRaw?: string,
): Promise<BudgetReservationResult> {
  return reserveProviderBudgetDetailed(
    providerId,
    effectiveCostRaw ?? process.env.SMARTEXIT_AI_TEST_MAX_COST_USD ?? '',
    { bypassConfigCooldownOnEdit: true },
  );
}

export async function reserveProviderRuntime(
  providerId: number,
  costRaw?: string,
) {
  if (process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
    return null;
  }

  const effectiveRaw = costRaw ?? process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD ?? '';
  if (process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD?.trim() === '0.0000' &&
      effectiveRaw !== '0.0000') {
    return null;
  }

  return reserveProviderBudget(
    providerId,
    effectiveRaw,
  );
}
