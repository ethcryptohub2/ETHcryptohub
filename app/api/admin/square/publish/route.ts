import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import { executeSquareJobById } from '../../../../../workers/square-publisher-worker';

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({
      queueId: z.coerce.number().int().positive(),
    }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: 'Invalid queue ID.' }, { status: 422 });

    const result = await executeSquareJobById(String(parsed.data.queueId), String(admin.id));
    if (!result.ok) {
      return NextResponse.json({
        ok: false,
        error: result.errorReason ?? 'Manual publish failed.',
        status: result.status,
      }, { status: result.httpStatus });
    }

    return NextResponse.json({
      ok: true,
      status: result.status,
      postId: result.postId,
      publicUrl: result.publicUrl,
      chartAttached: result.chartAttached,
      warning: result.errorReason,
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Manual publish request failed.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
