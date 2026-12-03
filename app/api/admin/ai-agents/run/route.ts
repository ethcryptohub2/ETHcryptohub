import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import { runAdvisoryAgents } from '../../../../../lib/ai/agent-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

const runSchema = z.object({
  agentId: z.number().int().positive().max(2147483647).optional(),
  forceRun: z.boolean().optional(),
}).strict();

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
    }
    const raw = await request.json().catch(() => ({}));
    const parsed = runSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid advisory run request' }, { status: 400, headers: noStore });
    }

    const result = await runAdvisoryAgents({
      agentId: parsed.data.agentId ?? null,
      triggerSource: 'ADMIN_MANUAL',
      forceRun: parsed.data.forceRun ?? true,
    });

    return NextResponse.json(result, { status: result.status, headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    }
    console.error('[ai-agents/run POST]', error);
    return NextResponse.json({ ok: false, error: 'Failed to run advisory agent' }, { status: 500, headers: noStore });
  }
}
