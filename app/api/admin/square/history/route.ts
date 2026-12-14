import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export const runtime = 'nodejs';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
});

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const parsed = z.object({
      page: z.coerce.number().int().min(1).max(10000).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(25),
      status: z.string().optional(),
      symbol: z.string().optional(),
      event: z.string().optional(),
      strategy: z.string().optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
    }).safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid history filters.' }, { status: 422 });
    const f = parsed.data;
    if (f.from && f.to && f.from > f.to) {
      return NextResponse.json({ error: 'The start date must not be after the end date.' }, { status: 422 });
    }
    const values: unknown[] = [];
    const clauses: string[] = [];
    const add = (clause: (index: number) => string, value: unknown) => {
      values.push(value); clauses.push(clause(values.length));
    };
    if (f.status) add((i) => `h.status=$${i}`, f.status);
    if (f.event) add((i) => `e.event_type=$${i}`, f.event);
    if (f.strategy) add((i) => `s.scanner_type=$${i}`, f.strategy);
    if (f.symbol) add((i) => `s.symbol ILIKE $${i}`, `%${f.symbol}%`);
    if (f.from) add((i) => `h.created_at >= $${i}::DATE`, f.from);
    if (f.to) add((i) => `h.created_at < ($${i}::DATE + INTERVAL '1 day')`, f.to);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const count = await query<{ total: string }>(
      `SELECT COUNT(*)::TEXT AS total FROM public.square_post_history h
       JOIN public.square_signal_events e ON e.id=h.signal_event_id
       JOIN public.market_signals s ON s.id=e.signal_id ${where}`,
      values,
    );
    const offset = (f.page - 1) * f.pageSize;
    const result = await query(
      `SELECT h.id::TEXT,h.post_id,h.public_url,h.status,h.content_snapshot,h.chart_url,
              h.latency_ms,h.error_code,h.error_reason,h.created_at,
              e.event_type,e.payload,e.signal_id::TEXT AS signal_id,
              s.symbol,s.scanner_type,s.side
         FROM public.square_post_history h
         JOIN public.square_signal_events e ON e.id=h.signal_event_id
         JOIN public.market_signals s ON s.id=e.signal_id
         ${where}
        ORDER BY h.created_at DESC,h.id DESC
        LIMIT $${values.length+1} OFFSET $${values.length+2}`,
      [...values, f.pageSize, offset],
    );
    return NextResponse.json({
      ok:true,
      items:result.rows,
      total:Number(count.rows[0]?.total ?? 0),
      page:f.page,
      pageSize:f.pageSize,
    }, { headers:{'Cache-Control':'no-store'} });
  } catch (error) {
    return NextResponse.json({ error:error instanceof AuthError ? error.message : 'Square history unavailable.' }, {
      status:error instanceof AuthError ? error.status : 503,
    });
  }
}
