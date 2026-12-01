import { pool } from '../db';

export async function reserveProviderBudget(providerId: number, raw: string) {
  if (!Number.isSafeInteger(providerId) || providerId < 1) return null;
  if (!/^\d{1,4}\.\d{4}$/.test(raw) || Number(raw) <= 0) return null;
  const db = await pool().connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    await db.query("SET LOCAL statement_timeout = '5s'");
    const config = await db.query('SELECT id FROM public.ai_provider_configs WHERE id = $1 AND enabled FOR UPDATE', [providerId]);
    if (!config.rowCount) {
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