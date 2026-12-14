import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const params = request.nextUrl.searchParams;
    for (const dateKey of ['from', 'to']) {
      const date = params.get(dateKey);
      const timestamp = date ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date)
        || !Number.isFinite(timestamp)
        || new Date(timestamp).toISOString().slice(0, 10) !== date)) {
        return NextResponse.json({ error: `Invalid ${dateKey} date filter.` }, { status: 422 });
      }
    }
    if (params.get('from') && params.get('to') && params.get('from')! > params.get('to')!) {
      return NextResponse.json({ error: 'The start date must not be after the end date.' }, { status: 422 });
    }
    const values: unknown[] = [];
    const clauses: string[] = [];
    const add = (clause: (index: number) => string, value: string | null) => {
      if (value) {
        values.push(value);
        clauses.push(clause(values.length));
      }
    };
    add((i) => `h.status=$${i}`, params.get('status'));
    add((i) => `e.event_type=$${i}`, params.get('event'));
    add((i) => `s.scanner_type=$${i}`, params.get('strategy'));
    add((i) => `s.symbol ILIKE $${i}`, params.get('symbol') ? `%${params.get('symbol')}%` : null);
    add((i) => `h.created_at >= $${i}::DATE`, params.get('from'));
    add((i) => `h.created_at < ($${i}::DATE + INTERVAL '1 day')`, params.get('to'));
    const result = await query(
      `SELECT e.signal_id::TEXT AS signal_id,e.event_type,s.symbol,s.scanner_type AS strategy,s.side,
              s.entry_price::TEXT AS entry_price,s.tp1::TEXT AS tp1,s.tp2::TEXT AS tp2,
              s.tp3::TEXT AS tp3,s.initial_stop::TEXT AS stop_loss,h.status,h.post_id,h.public_url,
              h.latency_ms,h.error_code,h.error_reason,h.created_at,h.content_snapshot AS content,h.chart_url
         FROM public.square_post_history h
         JOIN public.square_signal_events e ON e.id=h.signal_event_id
         JOIN public.market_signals s ON s.id=e.signal_id
         ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY h.created_at DESC,h.id DESC`,
      values,
    );
    const columns = [
      'signal_id','event_type','symbol','strategy','side','entry_price','tp1','tp2','tp3','stop_loss',
      'status','post_id','public_url','latency_ms','error_code','error_reason','created_at','content','chart_url',
    ];
    const rows = result.rows.map((row: Record<string, unknown>) => columns.map((column) => csvCell(row[column])).join(','));
    return new NextResponse([columns.join(','), ...rows].join('\r\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="square-post-history.csv"',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square export unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
