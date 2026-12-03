import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import { runAdvisoryAgents } from '../../../../../lib/ai/agent-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const runSchema = z.object({
  mode: z.enum(['DUE', 'SWEEP_ALL', 'SINGLE']).optional(),
  agentId: z.number().int().positive().max(2147483647).nullable().optional(),
  forceRun: z.boolean().optional(),
  limit: z.number().int().min(1).max(13).optional(),
}).strict();

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
    }

    const body = await request.json().catch(() => ({}));
    const parsed = runSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid run parameters', issues: parsed.error.flatten() },
        { status: 400, headers: noStore },
      );
    }

    if (parsed.data.mode === 'SINGLE' && !parsed.data.agentId) {
      return NextResponse.json(
        { error: 'agentId is required for SINGLE mode.' },
        { status: 400, headers: noStore },
      );
    }

    const forceRun = parsed.data.forceRun ?? (parsed.data.mode === 'SWEEP_ALL' || parsed.data.mode === 'SINGLE');
    const result = await runAdvisoryAgents({
      agentId: parsed.data.agentId ?? null,
      triggerSource: 'ADMIN_MANUAL',
      forceRun,
      limit: parsed.data.limit,
    });
    return NextResponse.json(result, { status: result.status, headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    }
    console.error('[ai-agents/run POST]', error);
    return NextResponse.json(
      { error: 'Failed to execute AI advisory agents.' },
      { status: 500, headers: noStore },
    );
  }
}
