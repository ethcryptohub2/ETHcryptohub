import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '@/lib/auth';
import {
  getAdaptiveProtectionSettings,
  updateAdaptiveProtectionSettings,
  type AdaptiveProtectionConfig,
} from '@/lib/adaptive-profit-protection';
import { progressivePriceMonitor } from '@/lib/progressive-price-monitor';
import { guardedPost } from '@/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireAdmin();
    const settings = await getAdaptiveProtectionSettings();
    const monitorHealth = progressivePriceMonitor.getHealth();

    return NextResponse.json(
      { data: settings, monitor: monitorHealth },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error fetching adaptive protection settings:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    const csrfBlocked = guardedPost(request);
    if (csrfBlocked) return csrfBlocked;
    const body = (await request.json()) as Partial<AdaptiveProtectionConfig>;

    // Validate ranges
    const updates: Partial<AdaptiveProtectionConfig> = {};
    if (typeof body.masterEnabled === 'boolean') updates.masterEnabled = body.masterEnabled;
    if (typeof body.shadowMode === 'boolean') updates.shadowMode = body.shadowMode;
    if (typeof body.emergencyStopKillSwitch === 'boolean') updates.emergencyStopKillSwitch = body.emergencyStopKillSwitch;
    if (Array.isArray(body.allowedUserIds)) {
      updates.allowedUserIds = body.allowedUserIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    }
    if (typeof body.standardStrategyEnabled === 'boolean') updates.standardStrategyEnabled = body.standardStrategyEnabled;
    if (typeof body.highRiskStrategyEnabled === 'boolean') updates.highRiskStrategyEnabled = body.highRiskStrategyEnabled;

    if (typeof body.threshold25RiskReductionPct === 'number') {
      updates.threshold25RiskReductionPct = Math.min(90, Math.max(10, body.threshold25RiskReductionPct));
    }
    if (typeof body.threshold50BreakevenEnabled === 'boolean') updates.threshold50BreakevenEnabled = body.threshold50BreakevenEnabled;
    if (typeof body.feeAdjustedBreakevenBufferPct === 'number') {
      updates.feeAdjustedBreakevenBufferPct = Math.min(1.0, Math.max(0.01, body.feeAdjustedBreakevenBufferPct));
    }
    if (typeof body.threshold75LockDistancePct === 'number') {
      updates.threshold75LockDistancePct = Math.min(50, Math.max(5, body.threshold75LockDistancePct));
    }
    if (typeof body.threshold90LockDistancePct === 'number') {
      updates.threshold90LockDistancePct = Math.min(80, Math.max(10, body.threshold90LockDistancePct));
    }
    if (typeof body.minSlAdjustmentIntervalSeconds === 'number') {
      updates.minSlAdjustmentIntervalSeconds = Math.min(300, Math.max(5, Math.round(body.minSlAdjustmentIntervalSeconds)));
    }
    if (typeof body.minPriceMovementPct === 'number') {
      updates.minPriceMovementPct = Math.min(2.0, Math.max(0.01, body.minPriceMovementPct));
    }
    if (typeof body.trailingCallbackRate === 'number') {
      updates.trailingCallbackRate = Math.min(5.0, Math.max(0.1, body.trailingCallbackRate));
    }

    const updated = await updateAdaptiveProtectionSettings(updates);
    const monitorHealth = progressivePriceMonitor.getHealth();

    return NextResponse.json(
      { data: updated, monitor: monitorHealth, message: 'Settings saved and applied successfully.' },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error updating adaptive protection settings:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal Server Error' },
      { status: 500 },
    );
  }
}
