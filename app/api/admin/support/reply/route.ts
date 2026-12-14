import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../../../lib/http';
import { ensureSupportSchema, type SupportMessageRow } from '../../../../../lib/support/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const replySchema = z.object({
  conversationId: z.string().regex(/^\d{1,18}$/),
  message: z.string().trim().min(1).max(4000),
  status: z.enum(['OPEN', 'ESCALATED', 'RESOLVED', 'CLOSED']).optional(),
}).strict();

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) {
    return NextResponse.json({ error: 'Refresh and retry.' }, { status: 403, headers: noStore });
  }
  try {
    const admin = await requireAdmin();
    await ensureSupportSchema();
    const parsed = replySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Valid conversationId and reply message are required.' }, { status: 400, headers: noStore });
    }

    const { conversationId, message, status } = parsed.data;
    const msgRes = await query<SupportMessageRow>(
      `INSERT INTO public.support_messages (conversation_id, sender_role, sender_user_id, content)
       VALUES ($1, 'ADMIN', $2, $3)
       RETURNING id::TEXT, conversation_id::TEXT, sender_role, sender_user_id::int,
                 content, ai_provider, ai_model, created_at::TEXT`,
      [conversationId, admin.id, message],
    );

    await query(
      `UPDATE public.support_conversations
          SET unread_for_user = unread_for_user + 1,
              unread_for_admin = 0,
              status = COALESCE($2, status),
              last_message_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [conversationId, status ?? null],
    );

    return NextResponse.json(
      { ok: true, message: msgRes.rows[0] },
      { status: 201, headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('[POST /api/admin/support/reply]', error);
    return NextResponse.json({ error: 'Unable to send Admin reply.' }, { status: 503, headers: noStore });
  }
}
