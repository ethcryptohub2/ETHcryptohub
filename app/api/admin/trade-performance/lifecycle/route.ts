import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '@/lib/auth';
import { getTradeLifecycleAudit, DateFilterType, PerformanceFilterParams } from '@/lib/trade-performance-analytics';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();

    const searchParams = request.nextUrl.searchParams;
    const environment = searchParams.get('environment') ?? 'DEMO';
    if (environment !== 'DEMO' && environment !== 'LIVE') {
      return NextResponse.json({ error: 'Invalid report environment.' }, { status: 422 });
    }

    const filterParams: PerformanceFilterParams & {
      page?: number;
      pageSize?: number;
      sortBy?: string;
      sortOrder?: 'ASC' | 'DESC';
      search?: string;
    } = {
      environment,
      dateFilter: (searchParams.get('dateFilter') as DateFilterType) || 'ALL_TIME',
      customFrom: searchParams.get('customFrom') || undefined,
      customTo: searchParams.get('customTo') || undefined,
      specificDate: searchParams.get('specificDate') || undefined,
      periodMode: (searchParams.get('periodMode') as 'opened' | 'closed' | 'both') || 'opened',
      customerId: searchParams.get('customerId') || 'ALL',
      strategy: (searchParams.get('strategy') as 'ALL' | 'STANDARD' | 'HIGH_RISK_SCALPING') || 'ALL',
      symbol: searchParams.get('symbol') || 'ALL',
      direction: (searchParams.get('direction') as 'ALL' | 'LONG' | 'SHORT') || 'ALL',
      status: (searchParams.get('status') as 'ALL' | 'OPEN' | 'CLOSED') || 'ALL',
      page: searchParams.get('page') ? Number(searchParams.get('page')) : 1,
      pageSize: searchParams.get('pageSize') ? Number(searchParams.get('pageSize')) : 25,
      sortBy: searchParams.get('sortBy') || 'created_at',
      sortOrder: (searchParams.get('sortOrder') as 'ASC' | 'DESC') || 'DESC',
      search: searchParams.get('search') || undefined,
    };

    const audit = await getTradeLifecycleAudit(filterParams);

    return NextResponse.json(
      { data: audit },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error in trade lifecycle audit API:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Lifecycle audit data unavailable.' },
      { status: 503 },
    );
  }
}
