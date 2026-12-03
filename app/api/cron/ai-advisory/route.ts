import { NextRequest, NextResponse } from 'next/server';
import { runAdvisoryAgents } from '@/lib/ai/agent-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function isAuthorized(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) return false;
  return req.headers.get('authorization') === `Bearer ${cronSecret}`;
}

async function handle(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const result = await runAdvisoryAgents({
      triggerSource: 'CRON',
      forceRun: false,
    });
    return NextResponse.json(result, { status: result.gated ? 200 : result.status });
  } catch (error) {
    console.error('[cron ai-advisory]', error);
    return NextResponse.json({ ok: false, error: 'Failed to execute advisory cron' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return handle(req);
}

export async function GET(req: NextRequest) {
  return handle(req);
}
