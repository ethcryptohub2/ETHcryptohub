import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;
import { validateSquareText } from '../../../../../lib/social-automation/square-client';

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({
      queueId: z.coerce.number().int().positive(),
      content: z.string().min(1).max(2000),
    }).strict().safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: 'Valid queue ID and post content are required.' }, { status: 422 });
    }

    const validatedContent = parsed.data.content.trim();
    try {
      validateSquareText(validatedContent);
    } catch (validationError) {
      return NextResponse.json({
        error: validationError instanceof Error ? validationError.message : 'Post content is invalid.',
      }, { status: 422 });
    }

    const result = await query<{ id: string; content: string }>(
      `UPDATE public.square_post_queue
          SET content=$2,
              custom_content_edited=TRUE,
              updated_at=NOW()
        WHERE id=$1
          AND status NOT IN ('PUBLISHED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
        RETURNING id::TEXT AS id, content`,
      [parsed.data.queueId, validatedContent],
    );
    if (!result.rowCount) {
      return NextResponse.json({ error: 'Queue item cannot be edited in its current state.' }, { status: 409 });
    }

    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'POST_EDITED',$2::JSONB)`,
      [admin.id, JSON.stringify({ queueId: parsed.data.queueId, length: validatedContent.length })],
    );

    return NextResponse.json({
      ok: true,
      id: result.rows[0]!.id,
      content: result.rows[0]!.content,
      custom_content_edited: true,
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Could not update queued post.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
