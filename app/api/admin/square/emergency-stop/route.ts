import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error:'Invalid CSRF' }, { status:403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({ emergencyStop:z.boolean() }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error:'Invalid emergency-stop value.' }, { status:422 });
    await query(
      `UPDATE public.square_settings SET emergency_stop=$1, master_auto_trigger=CASE WHEN $1 THEN FALSE ELSE master_auto_trigger END, updated_at=NOW() WHERE id=1`,
      [parsed.data.emergencyStop],
    );
    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'EMERGENCY_STOP',$2::JSONB)`,
      [admin.id, JSON.stringify({ emergencyStop:parsed.data.emergencyStop })],
    );
    return NextResponse.json({ ok:true });
  } catch (error) {
    return NextResponse.json({ error:error instanceof AuthError ? error.message : 'Emergency stop could not be updated.' }, {
      status:error instanceof AuthError ? error.status : 503,
    });
  }
}
