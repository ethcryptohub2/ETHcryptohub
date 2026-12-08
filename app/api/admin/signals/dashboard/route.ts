import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { getSignalDashboardData } from '../../../signals/_dashboard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store, max-age=0' };

const querySchema = z.object({
  scannerType: z.enum(['ALL', 'STANDARD', 'HIGH_RISK']).default('ALL'),
  symbol: z.string().trim().max(30).optional(),
  cycleFilter: z.enum(['ALL', 'CURRENT', 'PRIOR']).default('ALL'),
}).strict();

export async function GET(request: NextRequest) {
  try {
    const admin = await requireAdmin();
    const parsed = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid admin signal dashboard filters.' }, { status: 422, headers: noStore });
    }

    const data = await getSignalDashboardData({
      userId: admin.id,
      isAdmin: true,
      scannerType: parsed.data.scannerType,
      symbol: parsed.data.symbol,
      cycleFilter: parsed.data.cycleFilter,
    });

    return NextResponse.json({ data }, { headers: noStore });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Admin signal dashboard is unavailable.' },
      { status, headers: noStore },
    );
  }
}
