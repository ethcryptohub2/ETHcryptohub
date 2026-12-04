import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { query } from '../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const dateSchema = z.string().datetime({ offset: true });

type UsageSummaryRow = {
  provider_id: number | null;
  provider_name: string;
  provider_type: string;
  requests_total: number;
  requests_successful: number;
  requests_failed: number;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: string | null;
  reported_cost_usd: string | null;
  cache_hits: number;
  failover_events: number;
  rate_limit_events: number;
  average_response_ms: number | null;
  last_request_at: string | null;
};

type UsageEventRow = {
  request_id: string;
  provider_name: string;
  provider_type: string;
  attempt_number: number;
  agent_role: string;
  execution_mode: string;
  status: string;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: string | null;
  reported_cost_usd: string | null;
  response_ms: number | null;
  cache_hit: boolean;
  failover: boolean;
  rate_limited: boolean;
  sanitized_error_code: string | null;
  created_at: string;
};

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const now = new Date();
    const toRaw = request.nextUrl.searchParams.get('to');
    const fromRaw = request.nextUrl.searchParams.get('from');
    const from = fromRaw ?? new Date(now.getTime() - 7 * 86400000).toISOString();
    const to = toRaw ?? now.toISOString();
    const parsedFrom = dateSchema.safeParse(from);
    const parsedTo = dateSchema.safeParse(to);
    if (!parsedFrom.success || !parsedTo.success ||
        Date.parse(from) >= Date.parse(to) ||
        Date.parse(to) - Date.parse(from) > 366 * 86400000) {
      return NextResponse.json(
        { error: 'Use a valid date range no longer than 366 days.' },
        { status: 400, headers: noStore },
      );
    }

    const format = request.nextUrl.searchParams.get('format');
    if (format === 'csv') {
      const events = await query<UsageEventRow>(
        `SELECT e.request_id, COALESCE(p.provider_name, 'removed provider') AS provider_name,
                COALESCE(p.provider_type, 'UNKNOWN') AS provider_type,
                e.attempt_number, e.agent_role, e.execution_mode, e.status,
                e.input_tokens, e.output_tokens, e.estimated_cost_usd::text,
                e.reported_cost_usd::text, e.response_ms, e.cache_hit,
                e.failover, e.rate_limited, e.sanitized_error_code, e.created_at
           FROM public.ai_provider_usage_events e
           LEFT JOIN public.ai_provider_configs p ON p.id = e.provider_id
          WHERE e.created_at >= $1 AND e.created_at < $2
          ORDER BY e.created_at DESC, e.id DESC`,
        [from, to],
      );
      const columns: (keyof UsageEventRow)[] = [
        'request_id', 'provider_name', 'provider_type', 'attempt_number',
        'agent_role', 'execution_mode', 'status', 'input_tokens',
        'output_tokens', 'estimated_cost_usd', 'reported_cost_usd',
        'response_ms', 'cache_hit', 'failover', 'rate_limited',
        'sanitized_error_code', 'created_at',
      ];
      const csv = [
        columns.join(','),
        ...events.rows.map(row =>
          columns.map(column => csvCell(row[column])).join(','),
        ),
      ].join('\r\n');
      return new NextResponse(csv, {
        headers: {
          ...noStore,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="ai-usage.csv"',
        },
      });
    }

    const summary = await query<UsageSummaryRow>(
      `SELECT e.provider_id,
              COALESCE(p.provider_name, 'removed provider') AS provider_name,
              COALESCE(p.provider_type, 'UNKNOWN') AS provider_type,
              COUNT(*)::int AS requests_total,
              COUNT(*) FILTER (WHERE e.status IN ('SUCCESS','CACHE_HIT'))::int AS requests_successful,
              COUNT(*) FILTER (WHERE e.status IN ('FAILURE','RATE_LIMITED','BLOCKED'))::int AS requests_failed,
              SUM(e.input_tokens)::bigint AS input_tokens,
              SUM(e.output_tokens)::bigint AS output_tokens,
              SUM(e.estimated_cost_usd)::text AS estimated_cost_usd,
              SUM(e.reported_cost_usd)::text AS reported_cost_usd,
              COUNT(*) FILTER (WHERE e.cache_hit)::int AS cache_hits,
              COUNT(*) FILTER (WHERE e.failover)::int AS failover_events,
              COUNT(*) FILTER (WHERE e.rate_limited)::int AS rate_limit_events,
              AVG(e.response_ms)::int AS average_response_ms,
              MAX(e.created_at) AS last_request_at
         FROM public.ai_provider_usage_events e
         LEFT JOIN public.ai_provider_configs p ON p.id = e.provider_id
        WHERE e.created_at >= $1 AND e.created_at < $2
        GROUP BY e.provider_id, p.provider_name, p.provider_type
        ORDER BY requests_total DESC, provider_name`,
      [from, to],
    );
    const nextQuotaResetAt = new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1,
    )).toISOString();
    const recordedCostUsd = summary.rows.reduce((sum, row) => {
      const value = Number(row.reported_cost_usd ?? row.estimated_cost_usd ?? 0);
      return Number.isFinite(value) ? sum + value : sum;
    }, 0);
    return NextResponse.json({
      from,
      to,
      source: 'recorded provider usage events',
      billingVerified: false,
      billingVerification: 'NO_INDEPENDENT_PROVIDER_BILLING_EVIDENCE',
      recordedUsage: {
        estimatedCostUsd: Number(recordedCostUsd.toFixed(6)),
        costBasis: 'LOCAL_RECORDS_ONLY',
      },
      nextQuotaResetAt,
      summary: summary.rows,
    }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: 'Admin only' },
        { status: 403, headers: noStore },
      );
    }
    console.error('[ai-usage GET]', error);
    return NextResponse.json(
      { error: 'Failed to load AI usage.' },
      { status: 500, headers: noStore },
    );
  }
}
