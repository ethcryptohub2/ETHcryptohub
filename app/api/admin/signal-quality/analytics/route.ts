import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '@/lib/auth';
import { query } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireAdmin();
    const [settings, decisions, strategy, reasons, pnl, providers] = await Promise.all([
      query('SELECT * FROM public.signal_quality_settings WHERE id=1'),
      query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE deterministic_approved)::int AS approved,
        COUNT(*) FILTER (WHERE NOT deterministic_approved)::int AS rejected,
        ROUND(AVG(quality_score),2)::float8 AS average_score
        FROM public.signal_quality_decisions`),
      query(`SELECT scanner_type, COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE deterministic_approved)::int AS approved,
        ROUND(AVG(quality_score),2)::float8 AS average_score
        FROM public.signal_quality_decisions GROUP BY scanner_type ORDER BY scanner_type`),
      query(`SELECT reason, COUNT(*)::int AS count FROM public.signal_quality_decision_events d,
        LATERAL jsonb_array_elements_text(d.reasons) reason
        GROUP BY reason ORDER BY count DESC, reason LIMIT 20`),
      query<{ net_realized_pnl: string }>(`SELECT net_realized_pnl::text
        FROM public.trade_executions WHERE environment='DEMO' AND execution_status='CLOSED'
          AND net_realized_pnl IS NOT NULL ORDER BY closed_at, id`),
      query(`SELECT p.id, p.provider_name, p.provider_type, p.model_name, p.enabled,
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
    ]);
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
      decisions: decisions.rows[0] ?? { total: 0, approved: 0, rejected: 0, average_score: null },
      strategy: strategy.rows,
      reasons: reasons.rows,
      providers: providers.rows,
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
