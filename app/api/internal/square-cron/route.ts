import { NextRequest, NextResponse } from 'next/server';
import { tickSquareWorker } from '../../../../workers/square-publisher-worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: NextRequest) {
  const internalSource = request.headers.get('x-smartexit-internal-cron');
  const cronExpr = request.headers.get('x-smartexit-cron');
  if (internalSource !== 'cloudflare-worker' || !cronExpr) {
    return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 });
  }

  if (process.env.VERCEL === '1' || process.env.DISABLE_SQUARE_WORKER === 'true') {
    return NextResponse.json({ ok: false, disabled: true, reason: 'DISABLE_SQUARE_WORKER=true' });
  }

  try {
    const result = await tickSquareWorker({ maxJobs: 5, runCleanup: false });
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Square worker tick failed.';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
