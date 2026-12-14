import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../../lib/http';
import {
  ensureSupportSchema,
  type SupportAttachmentMeta,
  type SupportMessageRow,
  type SupportSettingsRow,
} from '../../../../lib/support/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const patchSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('update_settings'),
    globalEnabled: z.boolean(),
    aiAutoReplyEnabled: z.boolean().optional(),
    dailyCoinAnalysisLimit: z.number().int().min(1).max(50).optional(),
  }).strict(),
  z.object({
    action: z.literal('set_user_permission'),
    userId: z.number().int().positive(),
    supportEnabled: z.boolean(),
  }).strict(),
  z.object({
    action: z.literal('update_ticket_status'),
    conversationId: z.string().regex(/^\d{1,18}$/),
    status: z.enum(['OPEN', 'ESCALATED', 'RESOLVED', 'CLOSED']),
  }).strict(),
]);

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    await ensureSupportSchema();

    const conversationId = request.nextUrl.searchParams.get('conversationId');
    if (conversationId && /^\d{1,18}$/.test(conversationId)) {
      await query(
        `UPDATE public.support_conversations
            SET unread_for_admin = 0, updated_at = NOW()
          WHERE id = $1 AND unread_for_admin > 0`,
        [conversationId],
      );
      const [messagesRes, attachmentsRes] = await Promise.all([
        query<SupportMessageRow>(
          `SELECT id::TEXT, conversation_id::TEXT, sender_role, sender_user_id::int,
                  content, ai_provider, ai_model, created_at::TEXT
             FROM public.support_messages
            WHERE conversation_id = $1
            ORDER BY created_at ASC, id ASC
            LIMIT 200`,
          [conversationId],
        ),
        query<SupportAttachmentMeta>(
          `SELECT id::TEXT, conversation_id::TEXT, message_id::TEXT, user_id::int,
                  file_name, mime_type, size_bytes::int, created_at::TEXT
             FROM public.support_attachments
            WHERE conversation_id = $1
            ORDER BY created_at ASC`,
          [conversationId],
        ),
      ]);
      return NextResponse.json(
        {
          ok: true,
          conversationId,
          messages: messagesRes.rows,
          attachments: attachmentsRes.rows,
        },
        { headers: noStore },
      );
    }

    const [settingsRes, usersRes, conversationsRes] = await Promise.all([
      query<SupportSettingsRow>(
        `SELECT global_enabled, ai_auto_reply_enabled, welcome_message,
                COALESCE(daily_coin_analysis_limit, 5)::int AS daily_coin_analysis_limit,
                updated_at::TEXT
           FROM public.support_settings WHERE id = 1 LIMIT 1`,
      ),
      query<{
        id: number;
        email: string;
        full_name: string | null;
        role: string;
        support_enabled: boolean;
      }>(
        `SELECT u.id::int, u.email, u.full_name, u.role,
                COALESCE(p.support_enabled, TRUE) AS support_enabled
           FROM public.users u
           LEFT JOIN public.support_user_permissions p ON p.user_id = u.id
          ORDER BY u.id ASC
          LIMIT 200`,
      ),
      query<{
        id: string;
        user_id: number;
        customer_name: string | null;
        customer_email: string;
        subject: string;
        status: string;
        language: string;
        unread_for_admin: number;
        unread_for_user: number;
        escalated_at: string | null;
        last_message_at: string;
        message_count: number;
        latest_message: string | null;
      }>(
        `SELECT c.id::TEXT, c.user_id::int,
                u.full_name AS customer_name, u.email AS customer_email,
                c.subject, c.status, c.language,
                c.unread_for_admin, c.unread_for_user,
                c.escalated_at::TEXT, c.last_message_at::TEXT,
                (SELECT COUNT(*)::int FROM public.support_messages m WHERE m.conversation_id = c.id) AS message_count,
                (SELECT m.content FROM public.support_messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS latest_message
           FROM public.support_conversations c
           JOIN public.users u ON u.id = c.user_id
          ORDER BY c.unread_for_admin DESC, c.last_message_at DESC
          LIMIT 100`,
      ),
    ]);

    return NextResponse.json(
      {
        ok: true,
        settings: settingsRes.rows[0] ?? {
          global_enabled: true,
          ai_auto_reply_enabled: true,
          welcome_message: 'Hi! Ask SmartExit Support in English, Hindi, or Hinglish.',
          daily_coin_analysis_limit: 5,
          updated_at: new Date().toISOString(),
        },
        users: usersRes.rows,
        conversations: conversationsRes.rows,
      },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('[GET /api/admin/support]', error);
    return NextResponse.json({ error: 'Support inbox unavailable.' }, { status: 503, headers: noStore });
  }
}

export async function PATCH(request: NextRequest) {
  if (!validCsrf(request)) {
    return NextResponse.json({ error: 'Refresh and retry.' }, { status: 403, headers: noStore });
  }
  try {
    const admin = await requireAdmin();
    await ensureSupportSchema();
    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid support configuration update.' }, { status: 400, headers: noStore });
    }

    const payload = parsed.data;
    if (payload.action === 'update_settings') {
      await query(
        `UPDATE public.support_settings
            SET global_enabled = $1,
                ai_auto_reply_enabled = COALESCE($2, ai_auto_reply_enabled),
                daily_coin_analysis_limit = COALESCE($3, daily_coin_analysis_limit),
                updated_at = NOW()
          WHERE id = 1`,
        [payload.globalEnabled, payload.aiAutoReplyEnabled ?? null, payload.dailyCoinAnalysisLimit ?? null],
      );
      return NextResponse.json({ ok: true }, { headers: noStore });
    }

    if (payload.action === 'set_user_permission') {
      await query(
        `INSERT INTO public.support_user_permissions (user_id, support_enabled, updated_by, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           support_enabled = EXCLUDED.support_enabled,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
        [payload.userId, payload.supportEnabled, admin.id],
      );
      return NextResponse.json({ ok: true }, { headers: noStore });
    }

    await query(
      `UPDATE public.support_conversations
          SET status = $2, updated_at = NOW()
        WHERE id = $1`,
      [payload.conversationId, payload.status],
    );
    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('[PATCH /api/admin/support]', error);
    return NextResponse.json({ error: 'Unable to update support settings.' }, { status: 503, headers: noStore });
  }
}
