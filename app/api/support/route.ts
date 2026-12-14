import { NextRequest, NextResponse } from 'next/server';
import { currentUser } from '../../../lib/auth';
import * as db from '../../../lib/db';
const query = db.authQuery ?? db.query;
import { getCoinAnalysisQuota } from '../../../lib/support/coin-analysis';
import {
  getOrCreateActiveConversation,
  getSupportAccessState,
  type SupportAttachmentMeta,
  type SupportMessageRow,
} from '../../../lib/support/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  try {
    const user = await currentUser();
    if (!user) {
      return NextResponse.json(
        { ok: true, authenticated: false, enabled: false },
        { headers: noStore },
      );
    }

    const access = await getSupportAccessState(user.id);
    if (!access.effectiveEnabled && user.role !== 'admin') {
      return NextResponse.json(
        {
          ok: true,
          authenticated: true,
          enabled: false,
          globalEnabled: access.settings.global_enabled,
          userAllowed: access.userAllowed,
          unreadCount: 0,
        },
        { headers: noStore },
      );
    }

    const conversation = await getOrCreateActiveConversation(user.id);
    if (request.nextUrl.searchParams.get('markRead') === '1' && conversation.unread_for_user > 0) {
      await query(
        `UPDATE public.support_conversations
            SET unread_for_user = 0, updated_at = NOW()
          WHERE id = $1 AND user_id = $2`,
        [conversation.id, user.id],
      );
      conversation.unread_for_user = 0;
    }

    const coinQuota = await getCoinAnalysisQuota(user.id);
    const [messagesRes, attachmentsRes] = await Promise.all([
      query<SupportMessageRow>(
        `SELECT id::TEXT, conversation_id::TEXT, sender_role, sender_user_id::int,
                content, ai_provider, ai_model, created_at::TEXT
           FROM public.support_messages
          WHERE conversation_id = $1
          ORDER BY created_at ASC, id ASC
          LIMIT 100`,
        [conversation.id],
      ),
      query<SupportAttachmentMeta>(
        `SELECT id::TEXT, conversation_id::TEXT, message_id::TEXT, user_id::int,
                file_name, mime_type, size_bytes::int, created_at::TEXT
           FROM public.support_attachments
          WHERE conversation_id = $1 AND user_id = $2
          ORDER BY created_at ASC`,
        [conversation.id, user.id],
      ),
    ]);

    return NextResponse.json(
      {
        ok: true,
        authenticated: true,
        enabled: access.effectiveEnabled,
        globalEnabled: access.settings.global_enabled,
        userAllowed: access.userAllowed,
        welcomeMessage: access.settings.welcome_message,
        customerName: user.full_name?.trim() || user.email.split('@')[0] || 'Customer',
        customerUserId: user.id,
        unreadCount: Number(conversation.unread_for_user ?? 0),
        unreadForAdmin: Number(conversation.unread_for_admin ?? 0),
        conversation,
        messages: messagesRes.rows,
        attachments: attachmentsRes.rows,
        coinQuota,
      },
      { headers: noStore },
    );
  } catch (error) {
    console.error('[GET /api/support]', error);
    return NextResponse.json(
      { error: 'Customer support is temporarily unavailable.' },
      { status: 503, headers: noStore },
    );
  }
}
