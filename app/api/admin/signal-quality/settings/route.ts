import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '@/lib/auth';
import * as db from '@/lib/db';
const query = db.authQuery ?? db.query;
import { validCsrf } from '@/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const settingsSchema = z.object({
  minimumQualityScore: z.number().int().min(0).max(100),
  minimumRiskReward: z.number().min(1).max(20),
  maximumApprovedDaily: z.number().int().min(1).max(50),
  maximumConsecutiveLosses: z.number().int().min(1).max(10),
  symbolCooldownMinutes: z.number().int().min(30).max(60),
}).strict();

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
    }

    const parsed = settingsSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid signal quality settings.' }, { status: 422, headers: noStore });
    }
    const {
      minimumQualityScore,
      minimumRiskReward,
      maximumApprovedDaily,
      maximumConsecutiveLosses,
      symbolCooldownMinutes,
    } = parsed.data;
    const result = await query(
      `UPDATE public.signal_quality_settings
          SET minimum_quality_score = $1,
              minimum_risk_reward = $2,
              maximum_approved_daily = $3,
              maximum_consecutive_losses = $4,
              symbol_cooldown_minutes = $5,
              updated_at = NOW()
        WHERE id = 1
        RETURNING id, enabled, shadow_mode, customer_enforcement_enabled,
                  minimum_quality_score, minimum_risk_reward,
                  maximum_approved_daily, maximum_consecutive_losses,
                  symbol_cooldown_minutes, updated_at`,
      [minimumQualityScore, minimumRiskReward, maximumApprovedDaily, maximumConsecutiveLosses, symbolCooldownMinutes],
    );
    if (!result.rows[0]) {
      return NextResponse.json({ error: 'Signal quality settings are not initialized.' }, { status: 503, headers: noStore });
    }
    return NextResponse.json({ data: result.rows[0] }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('Signal quality settings update failed:', error);
    return NextResponse.json({ error: 'Signal quality settings could not be saved.' }, { status: 503, headers: noStore });
  }
}
