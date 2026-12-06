import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { getFreshCyclePreview, type TradingCycleEnvironment } from '../../../../../lib/trading-cycles';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();

    const envParam = (request.nextUrl.searchParams.get('environment') ?? 'DEMO').trim().toUpperCase();
    if (envParam !== 'DEMO' && envParam !== 'TESTNET') {
      return NextResponse.json({ error: 'Invalid cycle preview environment.' }, { status: 422 });
    }

    const data = await getFreshCyclePreview({
      environment: envParam as TradingCycleEnvironment,
    });

    return NextResponse.json(
      { data },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error fetching fresh cycle preview:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Fresh cycle preview unavailable.' },
      { status: 503 },
    );
  }
}
