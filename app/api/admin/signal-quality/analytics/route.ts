import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '@/lib/auth';
import { query } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function runBoundedQueries<T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
  concurrency: number,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results = new Array<unknown>(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < tasks.length) {
        const index = nextIndex++;
        results[index] = await tasks[index]();
      }
    }),
  );
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

export async function GET() {
  try {
    await requireAdmin();
    const [settings, decisions, strategy, reasons, aiHubReasons, pnl, providers, advisory, hubUsage, providerUsage, signalAccuracy, executionSummary] = await runBoundedQueries([
      () => query('SELECT * FROM public.signal_quality_settings WHERE id=1'),
      () => query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE decision_status = 'APPROVE')::int AS approved,
        COUNT(*) FILTER (WHERE decision_status = 'REJECT')::int AS rejected,
        COUNT(*) FILTER (WHERE decision_status = 'WAIT')::int AS waiting,
        COUNT(*) FILTER (WHERE shadow_mode AND NOT deterministic_approved AND effective_approved)::int AS shadow_retained,
        ROUND(AVG(quality_score),2)::float8 AS average_score
        FROM public.signal_quality_decisions`),
      () => query(`SELECT scanner_type, COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE deterministic_approved)::int AS approved,
        ROUND(AVG(quality_score),2)::float8 AS average_score
        FROM public.signal_quality_decisions GROUP BY scanner_type ORDER BY scanner_type`),
      () => query(`SELECT reason, COUNT(*)::int AS count FROM public.signal_quality_decision_events d,
        LATERAL jsonb_array_elements_text(d.reasons) reason
        GROUP BY reason ORDER BY count DESC, reason LIMIT 20`),
      () => query(`SELECT risk.reason, COUNT(*)::int AS count
        FROM public.signal_quality_decisions d
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(d.ai_advisory->'risks') = 'array'
            THEN d.ai_advisory->'risks' ELSE '[]'::jsonb END
        ) AS risk(reason)
        WHERE d.ai_advisory->>'source' = 'AI_HUB'
        GROUP BY risk.reason ORDER BY count DESC, risk.reason LIMIT 20`),
      () => query<{ net_realized_pnl: string }>(`SELECT net_realized_pnl::text
        FROM public.trade_executions WHERE environment='DEMO' AND execution_status='CLOSED'
          AND net_realized_pnl IS NOT NULL ORDER BY closed_at, id`),
      () => query(`SELECT p.id, p.provider_name, p.provider_type, p.model_name, p.enabled,
          (p.provider_type = 'OLLAMA' OR (p.is_free_tier AND p.free_eligibility_verified)) AS zero_cost_verified,
          p.daily_request_limit,
          COALESCE(usage.requests_today, 0)::int AS requests_today,
          latest.status AS last_status, latest.response_ms, latest.created_at AS last_tested_at,
          latest.sanitized_error_code
        FROM public.ai_provider_configs p
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(u.requests_total) FILTER (
            WHERE u.period_hour >= date_trunc('day', NOW(), 'UTC')
          ), 0)::int AS requests_today
          FROM public.ai_provider_usage u
          WHERE u.provider_id = p.id
        ) usage ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.status, e.response_ms, e.created_at, e.sanitized_error_code
          FROM public.ai_provider_usage_events e
          WHERE e.provider_id = p.id
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 1
        ) latest ON TRUE
        ORDER BY p.priority, p.id`),
      () => query(`SELECT
        COUNT(*) FILTER (WHERE ai_advisory->>'source' = 'AI_HUB' AND ai_advisory->>'decision' = 'APPROVE')::int AS approved,
        COUNT(*) FILTER (WHERE ai_advisory->>'source' = 'AI_HUB' AND ai_advisory->>'decision' = 'REJECT')::int AS rejected,
        COUNT(*) FILTER (WHERE ai_advisory->>'source' = 'AI_HUB' AND ai_advisory->>'decision' = 'WAIT')::int AS waiting,
        COUNT(*) FILTER (WHERE ai_advisory->>'source' = 'AI_HUB_GATE')::int AS not_sent,
        COUNT(DISTINCT ai_advisory->>'request_id') FILTER (WHERE ai_advisory->>'source' = 'AI_HUB')::int AS batches
        FROM public.signal_quality_decisions`),
      () => query(`SELECT ai_advisory->>'provider' AS provider,
        ai_advisory->>'provider_type' AS provider_type,
        ai_advisory->>'model' AS model,
        COUNT(*)::int AS signal_decisions,
        COUNT(DISTINCT ai_advisory->>'request_id')::int AS batches,
        COUNT(*) FILTER (WHERE ai_advisory->>'decision' = 'APPROVE')::int AS approved,
        COUNT(*) FILTER (WHERE ai_advisory->>'decision' = 'REJECT')::int AS rejected,
        COUNT(*) FILTER (WHERE ai_advisory->>'decision' = 'WAIT')::int AS waiting,
        ROUND(AVG(NULLIF(ai_advisory->>'quality_score', '')::numeric), 2)::float8 AS average_quality_score,
        ROUND(AVG(NULLIF(ai_advisory->>'latency_ms', '')::numeric))::int AS average_latency_ms,
        NULL::text AS cost_usd
        FROM public.signal_quality_decisions
        WHERE ai_advisory->>'source' = 'AI_HUB'
        GROUP BY ai_advisory->>'provider', ai_advisory->>'provider_type', ai_advisory->>'model'
        ORDER BY provider`),
      () => query(`SELECT e.provider_id, p.provider_name,
        COUNT(*)::int AS requests,
        COUNT(*) FILTER (WHERE e.status = 'SUCCESS')::int AS successful,
        COUNT(*) FILTER (WHERE e.status IN ('FAILURE','RATE_LIMITED'))::int AS failed,
        COALESCE(SUM(e.input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(e.output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(e.estimated_cost_usd), 0)::text AS estimated_cost_usd,
        COALESCE(SUM(e.reported_cost_usd), 0)::text AS reported_cost_usd,
        COUNT(e.reported_cost_usd)::int AS reported_cost_events,
        ROUND(AVG(e.response_ms) FILTER (WHERE e.response_ms IS NOT NULL))::int AS average_response_ms,
        COUNT(*) FILTER (WHERE e.failover)::int AS failover_attempts
        FROM public.ai_provider_usage_events e
        LEFT JOIN public.ai_provider_configs p ON p.id = e.provider_id
        WHERE e.created_at >= NOW() - INTERVAL '30 days'
        GROUP BY e.provider_id, p.provider_name
        ORDER BY p.provider_name NULLS LAST, e.provider_id`),
      () => query(`SELECT
        COUNT(*)::int AS total_signals,
        COUNT(*) FILTER (WHERE scanner_type = 'STANDARD')::int AS standard_signals,
        COUNT(*) FILTER (WHERE scanner_type = 'HIGH_RISK')::int AS high_risk_signals,
        COUNT(*) FILTER (WHERE side = 'LONG')::int AS long_signals,
        COUNT(*) FILTER (WHERE side = 'SHORT')::int AS short_signals,
        COUNT(*) FILTER (WHERE status = 'MISSED' OR entry_status = 'MISSED')::int AS missed_entries,
        COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired_signals,
        COUNT(*) FILTER (WHERE status = 'STOP_LOSS_HIT')::int AS stop_loss_hit,
        COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_signals,
        COUNT(*) FILTER (WHERE status = 'AMBIGUOUS')::int AS ambiguous_signals,
        ROUND(AVG(EXTRACT(EPOCH FROM (generated_at - last_candle_close_at))) FILTER (WHERE last_candle_close_at IS NOT NULL)::numeric, 1)::float8 AS avg_gen_delay_sec,
        ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (generated_at - last_candle_close_at))) FILTER (WHERE last_candle_close_at IS NOT NULL))::numeric, 1)::float8 AS med_gen_delay_sec,
        COUNT(simulated_pnl)::int AS simulated_pnl_count,
        ROUND(AVG(simulated_pnl)::numeric, 4)::float8 AS avg_simulated_pnl
        FROM public.market_signals`),
      () => query(`SELECT
        COUNT(*)::int AS total_executions,
        COUNT(*) FILTER (WHERE reconciliation_status = 'RECONCILED')::int AS reconciled_executions,
        COUNT(*) FILTER (WHERE reconciliation_status = 'PENDING')::int AS pending_reconciliation,
        COUNT(*) FILTER (WHERE actual_fill_price IS NULL)::int AS missing_entry_fills,
        COUNT(*) FILTER (WHERE exit_fill_price IS NULL)::int AS missing_exit_fills
        FROM public.trade_executions`),
    ] as const, 3);
    const values = pnl.rows.map((row) => Number(row.net_realized_pnl));
    const wins = values.filter((value) => value > 0);
    const losses = values.filter((value) => value < 0);
    const grossProfit = wins.reduce((sum, value) => sum + value, 0);
    const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
    let equity = 0;
    let peak = 0;
    let maximumDrawdown = 0;
    for (const value of values) {
      equity += value;
      peak = Math.max(peak, equity);
      maximumDrawdown = Math.max(maximumDrawdown, peak - equity);
    }
    return NextResponse.json({ data: {
      settings: settings.rows[0] ?? null,
      decisions: decisions.rows[0] ?? { total: 0, approved: 0, rejected: 0, waiting: 0, shadow_retained: 0, average_score: null },
      advisory: advisory.rows[0] ?? { approved: 0, rejected: 0, waiting: 0, not_sent: 0, batches: 0 },
      hubUsage: hubUsage.rows,
      aiHubReasons: aiHubReasons.rows,
      strategy: strategy.rows,
      reasons: reasons.rows,
      providers: providers.rows,
      providerUsage: providerUsage.rows,
      signalAccuracy: signalAccuracy.rows[0] ?? null,
      executionSummary: executionSummary.rows[0] ?? null,
      performance: {
        trades: values.length,
        netPnl: values.reduce((sum, value) => sum + value, 0),
        winRate: values.length ? wins.length / values.length : null,
        profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
        expectancy: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
        maximumDrawdown,
      },
      warning: 'Performance is historical Demo execution evidence. Shadow decisions are not claimed as causal improvement.',
    } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Signal quality analytics unavailable.' }, { status: 503 });
  }
}
