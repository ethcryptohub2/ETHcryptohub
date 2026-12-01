import { pool } from '../db';
import { isAiDispatchAllowed } from './dispatch-policy';

export async function reserveProviderBudget(providerId: number, raw: string) {
  if (!Number.isSafeInteger(providerId) || providerId < 1) return null;
  if (!/^\d{1,4}\.\d{4}$/.test(raw)) return null;
  const cost = Number(raw);
  if (!Number.isFinite(cost) || cost < 0) return null;
  const db = await pool().connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    await db.query("SET LOCAL statement_timeout = '5s'");
    const config = await db.query<{
      id: number;
      enabled: boolean;
      is_free_tier: boolean;
      free_eligibility_verified: boolean;
      daily_token_limit: number;
      max_output_tokens: number;
    }>(
      `SELECT id, enabled, is_free_tier, free_eligibility_verified,
              daily_token_limit, max_output_tokens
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
    const allowed = isAiDispatchAllowed({
      settings: settings ?? null,
      environmentEnabled:
        process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
      estimatedRequestCostUsd: cost,
      freeEligibilityVerified: Boolean(
        provider?.enabled &&
        provider.is_free_tier &&
        provider.free_eligibility_verified,
      ),
      freeUseAuthorized:
        process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
    });
    if (!provider?.enabled || !settings || !allowed ||
        provider.daily_token_limit < provider.max_output_tokens) {
      await db.query('ROLLBACK');
      return null;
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
      return null;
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
    await db.query('COMMIT');
    return result.rows[0]?.period_hour ?? null;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    db.release(discard);
  }
}


export async function reserveProviderTest(providerId: number) {
  return reserveProviderBudget(
    providerId,
    process.env.SMARTEXIT_AI_TEST_MAX_COST_USD ?? '',
  );
}

export async function reserveProviderRuntime(providerId: number) {
  if (process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
    return null;
  }

  return reserveProviderBudget(
    providerId,
    process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD ?? '',
  );
}