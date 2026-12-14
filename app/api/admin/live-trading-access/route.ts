import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const permissionSchema = z.object({
  userId: z.number().int().positive(),
  eligible: z.boolean(), manualEnabled: z.boolean(), automaticEnabled: z.boolean(),
  standardEnabled: z.boolean(), highRiskEnabled: z.boolean(), paused: z.boolean(),
  progressiveSlEnabled: z.boolean(), liveNotificationsEnabled: z.boolean(),
  maxRiskPercent: z.number().positive().max(2), maxLeverage: z.number().int().min(1).max(20),
  maxPositionNotional: z.number().positive(), maxTotalExposure: z.number().positive(),
  maxConcurrentPositions: z.number().int().min(1).max(10), dailyLossLimit: z.number().positive(),
  dailyTradeLimit: z.number().int().min(1).max(100), minimumAvailableMargin: z.number().nonnegative(),
  slippageTolerancePercent: z.number().positive().max(2), consecutiveLossLimit: z.number().int().min(1).max(20),
  expiresAt: z.string().datetime().nullable(), adminNote: z.string().trim().max(2000),
  reason: z.string().trim().min(10).max(1000), confirmSensitiveChange: z.literal(true),
}).strict();

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const auditUserId = request.nextUrl.searchParams.get('auditUserId');
    if (auditUserId !== null) {
      const target = z.coerce.number().int().min(1).max(2147483647).safeParse(auditUserId);
      if (!target.success) return NextResponse.json({ error: 'Invalid audit user ID.' }, { status: 422, headers: noStore });
      const history = await query(
        `SELECT id::TEXT, admin_user_id, action, reason, created_at
           FROM public.live_trading_permission_audit_log WHERE user_id = $1
          ORDER BY created_at DESC, id DESC LIMIT 30`, [target.data],
      );
      return NextResponse.json({ data: history.rows }, { headers: noStore });
    }
    const search = request.nextUrl.searchParams.get('q')?.trim().slice(0, 120) ?? '';
    const like = `%${search.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
    const result = await query(
      `SELECT u.id, u.email, u.full_name, u.is_active,
              s.subscription_status, s.trial_expires_at, s.premium_expires_at,
              COALESCE(p.eligible, FALSE) AS eligible,
              COALESCE(p.manual_enabled, FALSE) AS manual_enabled,
              COALESCE(p.automatic_enabled, FALSE) AS automatic_enabled,
              COALESCE(p.standard_enabled, FALSE) AS standard_enabled,
              COALESCE(p.high_risk_enabled, FALSE) AS high_risk_enabled,
              COALESCE(p.paused, TRUE) AS paused,
              COALESCE(p.progressive_sl_enabled, FALSE) AS progressive_sl_enabled,
              COALESCE(p.live_notifications_enabled, TRUE) AS live_notifications_enabled,
              COALESCE(p.max_risk_percent, 0.50)::TEXT AS max_risk_percent,
              COALESCE(p.max_leverage, 2) AS max_leverage,
              COALESCE(p.max_position_notional, 100)::TEXT AS max_position_notional,
              COALESCE(p.max_total_exposure, 200)::TEXT AS max_total_exposure,
              COALESCE(p.max_concurrent_positions, 1) AS max_concurrent_positions,
              COALESCE(p.daily_loss_limit, 25)::TEXT AS daily_loss_limit,
              COALESCE(p.daily_trade_limit, 3) AS daily_trade_limit,
              COALESCE(p.minimum_available_margin, 50)::TEXT AS minimum_available_margin,
              COALESCE(p.slippage_tolerance_percent, 0.25)::TEXT AS slippage_tolerance_percent,
              COALESCE(p.consecutive_loss_limit, 3) AS consecutive_loss_limit,
              p.consented_at, p.expires_at, p.admin_note,
              CASE
                WHEN p.user_id IS NULL THEN 'Demo Only'
                WHEN NOT p.eligible THEN 'Live Access Revoked'
                WHEN p.expires_at <= NOW() THEN 'Live Access Expired'
                WHEN u.is_active <> 1 OR p.paused THEN 'Live Trading Paused'
                WHEN p.consented_at IS NULL THEN 'Live Eligible · Consent Required'
                WHEN NOT EXISTS (SELECT 1 FROM public.exchange_api_credentials c
                  WHERE c.user_id = u.id AND c.exchange = 'BINANCE' AND c.environment = 'LIVE'
                    AND c.environment_confirmed AND c.last_verified_at IS NOT NULL)
                  THEN 'Live Eligible · Credential Verification Required'
                ELSE 'Credentials Verified · Execution Approval Required'
              END AS live_status,
              EXISTS (SELECT 1 FROM public.binance_api_credentials c
                       WHERE c.user_id = u.id AND c.environment = 'LIVE' AND c.environment_confirmed = TRUE) AS live_credentials_connected
         FROM public.users u
         LEFT JOIN public.subscriptions s ON s.user_id = u.id
         LEFT JOIN public.user_live_trading_permissions p ON p.user_id = u.id
        WHERE u.role <> 'admin' AND ($1 = '' OR u.email ILIKE $2 ESCAPE '\\'
              OR COALESCE(u.full_name, '') ILIKE $2 ESCAPE '\\' OR u.id::TEXT = $1)
        ORDER BY u.created_at DESC, u.id DESC LIMIT 100`,
      [search, like],
    );
    return NextResponse.json({ data: result.rows }, { headers: noStore });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503;
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Live Trading access data is unavailable.' }, { status, headers: noStore });
  }
}

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Refresh and retry.' }, { status: 403, headers: noStore });
  try {
    const admin = await requireAdmin();
    const parsed = permissionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid or unsafe Live Trading permission settings.' }, { status: 422, headers: noStore });
    const d = parsed.data;
    if (d.progressiveSlEnabled) {
      return NextResponse.json({ error: 'Progressive SL is awaiting separate Live validation.' }, { status: 422, headers: noStore });
    }
    if ((!d.eligible && (d.manualEnabled || d.automaticEnabled || d.standardEnabled || d.highRiskEnabled || d.progressiveSlEnabled)) ||
        d.maxPositionNotional > d.maxTotalExposure) {
      return NextResponse.json({ error: 'Permission combination is inconsistent or exceeds total exposure.' }, { status: 422, headers: noStore });
    }
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const target = await client.query("SELECT id FROM public.users WHERE id = $1 AND role <> 'admin' FOR UPDATE", [d.userId]);
      if (!target.rowCount) { await client.query('ROLLBACK'); return NextResponse.json({ error: 'User was not found.' }, { status: 404, headers: noStore }); }
      const previous = await client.query('SELECT * FROM public.user_live_trading_permissions WHERE user_id = $1 FOR UPDATE', [d.userId]);
      await client.query(
        `INSERT INTO public.user_live_trading_permissions (
           user_id, eligible, manual_enabled, automatic_enabled, standard_enabled, high_risk_enabled,
           paused, progressive_sl_enabled, live_notifications_enabled, max_risk_percent, max_leverage,
           max_position_notional, max_total_exposure, max_concurrent_positions, daily_loss_limit,
           daily_trade_limit, minimum_available_margin, slippage_tolerance_percent, consecutive_loss_limit,
           expires_at, admin_note, updated_by_admin_id, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           eligible=EXCLUDED.eligible, manual_enabled=EXCLUDED.manual_enabled,
           consented_at=CASE WHEN NOT EXCLUDED.eligible OR NOT user_live_trading_permissions.eligible
                             THEN NULL ELSE user_live_trading_permissions.consented_at END,
           automatic_enabled=EXCLUDED.automatic_enabled, standard_enabled=EXCLUDED.standard_enabled,
           high_risk_enabled=EXCLUDED.high_risk_enabled, paused=EXCLUDED.paused,
           progressive_sl_enabled=EXCLUDED.progressive_sl_enabled,
           live_notifications_enabled=EXCLUDED.live_notifications_enabled,
           max_risk_percent=EXCLUDED.max_risk_percent, max_leverage=EXCLUDED.max_leverage,
           max_position_notional=EXCLUDED.max_position_notional, max_total_exposure=EXCLUDED.max_total_exposure,
           max_concurrent_positions=EXCLUDED.max_concurrent_positions, daily_loss_limit=EXCLUDED.daily_loss_limit,
           daily_trade_limit=EXCLUDED.daily_trade_limit, minimum_available_margin=EXCLUDED.minimum_available_margin,
           slippage_tolerance_percent=EXCLUDED.slippage_tolerance_percent,
           consecutive_loss_limit=EXCLUDED.consecutive_loss_limit, expires_at=EXCLUDED.expires_at,
           admin_note=EXCLUDED.admin_note, updated_by_admin_id=EXCLUDED.updated_by_admin_id, updated_at=NOW()`,
        [d.userId,d.eligible,d.manualEnabled,d.automaticEnabled,d.standardEnabled,d.highRiskEnabled,d.paused,
         d.progressiveSlEnabled,d.liveNotificationsEnabled,d.maxRiskPercent,d.maxLeverage,d.maxPositionNotional,
         d.maxTotalExposure,d.maxConcurrentPositions,d.dailyLossLimit,d.dailyTradeLimit,d.minimumAvailableMargin,
         d.slippageTolerancePercent,d.consecutiveLossLimit,d.expiresAt,d.adminNote || null,admin.id],
      );
      const current = await client.query('SELECT * FROM public.user_live_trading_permissions WHERE user_id = $1', [d.userId]);
      await client.query(
        `INSERT INTO public.live_trading_permission_audit_log
           (user_id, admin_user_id, action, previous_values, new_values, reason)
         VALUES ($1,$2,$3,$4::JSONB,$5::JSONB,$6)`,
        [d.userId, admin.id, d.eligible ? 'PERMISSIONS_UPDATED' : 'ACCESS_REVOKED',
         JSON.stringify(previous.rows[0] ?? {}), JSON.stringify(current.rows[0] ?? {}), d.reason],
      );
      if (!d.eligible || !d.automaticEnabled || d.paused) {
        await client.query(
          'UPDATE public.user_trading_settings SET live_auto_trade_enabled = FALSE WHERE user_id = $1',
          [d.userId],
        );
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    return NextResponse.json({ data: { updated: true } }, { headers: noStore });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503;
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Live Trading permissions were not changed.' }, { status, headers: noStore });
  }
}
