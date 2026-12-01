import { NextRequest, NextResponse } from 'next/server';
import { processOneSquareJob } from '@/workers/square-publisher-worker';

export const dynamic = 'force-dynamic';

function isAuthorized(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) return false;
  const authHeader = req.headers.get('authorization');
  return authHeader === `Bearer ${cronSecret}`;
}

async function handle(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const processed = await processOneSquareJob();
    return NextResponse.json({ ok: true, processed });
  } catch (error) {
    console.error('Cron square-publish failed:', error);
    return NextResponse.json(
      { ok: false, error: 'Failed to process Binance Square queue job.' },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  return handle(req);
}

export async function GET(req: NextRequest) {
  return handle(req);
}
