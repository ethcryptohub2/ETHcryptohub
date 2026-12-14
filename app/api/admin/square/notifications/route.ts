import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export async function GET() {
  try {
    await requireAdmin();
    const result = await query(
      `SELECT id,event_type,details,created_at
         FROM public.square_notification_events
        ORDER BY created_at DESC
        LIMIT 50`,
    );
    return NextResponse.json({ ok: true, events: result.rows }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square notifications are unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
