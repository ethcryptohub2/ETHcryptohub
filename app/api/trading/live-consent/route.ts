import { NextRequest } from 'next/server';
import { z } from 'zod';
import { AuthError, requireUser } from '../../../../lib/auth';
import { validCsrf } from '../../../../lib/http';
import { LiveAccessError, recordLiveConsent } from '../../../../lib/live-trading-access';
import { query } from '../../../../lib/db';

const headers = { 'Cache-Control': 'no-store' };
const consent = z.object({ acknowledgeRealMoneyRisk: z.literal(true) }).strict();
const mode = z.object({ executionMode: z.enum(['CONFIRM', 'AUTOMATIC']) }).strict();

export async function PUT(request: NextRequest) {
  if (!validCsrf(request)) return Response.json({ error: 'Refresh and retry.' }, { status: 403, headers });
  try {
    const user = await requireUser();
    const parsed = mode.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'Invalid Live execution mode.' }, { status: 422, headers });
    const result = await query(
      `WITH allowed AS (
        SELECT user_id FROM public.user_live_trading_permissions
         WHERE user_id = $1 AND eligible AND consented_at IS NOT NULL
           AND (expires_at IS NULL OR expires_at > NOW())
           AND CASE WHEN $2::text = 'CONFIRM' THEN manual_enabled ELSE automatic_enabled END
         FOR UPDATE
      )
      INSERT INTO public.user_trading_settings (user_id, live_execution_mode, live_auto_trade_enabled)
        SELECT user_id, $2, FALSE FROM allowed
      ON CONFLICT (user_id) DO UPDATE SET live_execution_mode = EXCLUDED.live_execution_mode,
        live_auto_trade_enabled = FALSE, updated_at = NOW()
      RETURNING live_execution_mode`, [user.id, parsed.data.executionMode],
    );
    if (!result.rows[0]) return Response.json({ error: 'This Live execution mode is unavailable for your account.' }, { status: 403, headers });
    return Response.json({ data: result.rows[0] }, { headers });
  } catch (error) {
    if (error instanceof AuthError) return Response.json({ error: error.message }, { status: error.status, headers });
    return Response.json({ error: 'Live mode preference could not be saved.' }, { status: 503, headers });
  }
}

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return Response.json({ error: 'Refresh and retry.' }, { status: 403, headers });
  try {
    const user = await requireUser();
    if (!consent.safeParse(await request.json().catch(() => null)).success) {
      return Response.json({ error: 'Explicit real-money risk consent is required.' }, { status: 422, headers });
    }
    await recordLiveConsent(user.id);
    return Response.json({ data: { consentRecorded: true } }, { headers });
  } catch (error) {
    if (error instanceof AuthError || error instanceof LiveAccessError) {
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    return Response.json({ error: 'Consent could not be recorded.' }, { status: 503, headers });
  }
}
