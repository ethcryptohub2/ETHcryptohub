import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireUser } from '../../../../lib/auth';
import { quotaExhaustedReply, tryConsumeCoinAnalysisSlot } from '../../../../lib/support/coin-analysis';
import * as db from '../../../../lib/db';
const query = db.authQuery ?? db.query;
const withTransaction = db.withAuthTransaction ?? db.withTransaction;
import { validCsrf } from '../../../../lib/http';
import { generateSupportAiReply } from '../../../../lib/support/ai-support';
import {
  getOrCreateActiveConversation,
  getSupportAccessState,
  type SupportAttachmentMeta,
  type SupportMessageRow,
} from '../../../../lib/support/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const postSchema = z.object({
  message: z.string().trim().max(4000).optional().default(''),
  language: z.enum(['auto', 'en', 'hi', 'hinglish']).optional().default('auto'),
  attachmentIds: z.array(z.string().uuid()).max(5).optional().default([]),
  escalate: z.boolean().optional().default(false),
}).strict();

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) {
    return NextResponse.json({ error: 'Refresh and retry.' }, { status: 403, headers: noStore });
  }
  try {
    const user = await requireUser();
    const access = await getSupportAccessState(user.id);
    if (!access.effectiveEnabled) {
      return NextResponse.json(
        { error: 'Customer support is currently disabled for your account.' },
        { status: 403, headers: noStore },
      );
    }

    const parsed = postSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid support message payload.' }, { status: 400, headers: noStore });
    }
    const { message, language, attachmentIds, escalate } = parsed.data;
    if (!escalate && !message && attachmentIds.length === 0) {
      return NextResponse.json({ error: 'Enter a message or attach a screenshot.' }, { status: 400, headers: noStore });
    }

    const conversation = await getOrCreateActiveConversation(user.id);

    // Verify all attachments belong to this user and conversation
    let linkedAttachments: SupportAttachmentMeta[] = [];
    if (attachmentIds.length > 0) {
      const attRes = await query<SupportAttachmentMeta>(
        `SELECT id::TEXT, conversation_id::TEXT, message_id::TEXT, user_id::int,
                file_name, mime_type, size_bytes::int, created_at::TEXT
           FROM public.support_attachments
          WHERE id = ANY($1::uuid[]) AND user_id = $2 AND conversation_id = $3`,
        [attachmentIds, user.id, conversation.id],
      );
      if (attRes.rows.length !== attachmentIds.length) {
        return NextResponse.json({ error: 'Invalid or unauthorized attachment reference.' }, { status: 403, headers: noStore });
      }
      linkedAttachments = attRes.rows;
    }

    const createdMessages: SupportMessageRow[] = [];
    if (message || linkedAttachments.length > 0) {
      const userMsgContent = message || `[Attached ${linkedAttachments.length} screenshot(s)]`;
      const insertedUser = await query<SupportMessageRow>(
        `INSERT INTO public.support_messages (conversation_id, sender_role, sender_user_id, content)
         VALUES ($1, 'USER', $2, $3)
         RETURNING id::TEXT, conversation_id::TEXT, sender_role, sender_user_id::int,
                   content, ai_provider, ai_model, created_at::TEXT`,
        [conversation.id, user.id, userMsgContent],
      );
      const userMsg = insertedUser.rows[0]!;
      createdMessages.push(userMsg);

      if (linkedAttachments.length > 0) {
        await query(
          `UPDATE public.support_attachments
              SET message_id = $1
            WHERE id = ANY($2::uuid[]) AND user_id = $3 AND conversation_id = $4`,
          [userMsg.id, attachmentIds, user.id, conversation.id],
        );
      }

      await query(
        `UPDATE public.support_conversations
            SET language = $2,
                unread_for_admin = unread_for_admin + 1,
                unread_for_user = 0,
                status = CASE WHEN status IN ('RESOLVED', 'CLOSED') THEN 'OPEN' ELSE status END,
                last_message_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [conversation.id, language],
      );
    }

    if (escalate) {
      const escalationText = language === 'hi'
        ? 'आपका टिकट मानव एडमिन सहायता के लिए एस्केलेट कर दिया गया है। उत्तर आने पर आपको सूचना मिलेगी।'
        : language === 'hinglish'
          ? 'Aapka ticket human Admin support ko escalate kar diya gaya hai. Reply aane par aapko notification milega.'
          : 'Your support ticket has been escalated to a human Admin. You will receive a notification as soon as an Admin replies.';

      await query(
        `UPDATE public.support_conversations
            SET status = 'ESCALATED',
                escalated_at = COALESCE(escalated_at, NOW()),
                unread_for_admin = unread_for_admin + 1,
                last_message_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [conversation.id],
      );
      const sysRes = await query<SupportMessageRow>(
        `INSERT INTO public.support_messages (conversation_id, sender_role, content)
         VALUES ($1, 'SYSTEM', $2)
         RETURNING id::TEXT, conversation_id::TEXT, sender_role, sender_user_id::int,
                   content, ai_provider, ai_model, created_at::TEXT`,
        [conversation.id, escalationText],
      );
      if (sysRes.rows[0]) createdMessages.push(sysRes.rows[0]);

      return NextResponse.json(
        { ok: true, status: 'ESCALATED', createdMessages },
        { headers: noStore },
      );
    }

    if (access.settings.ai_auto_reply_enabled) {
      const historyRes = await query<{ sender_role: string; content: string }>(
        `SELECT sender_role, content
           FROM public.support_messages
          WHERE conversation_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 8`,
        [conversation.id],
      );
      const aiReply = await generateSupportAiReply({
        conversationId: conversation.id,
        userMessage: message || 'Please check my attached screenshot.',
        language,
        history: historyRes.rows.reverse(),
        attachments: linkedAttachments,
        user,
      });

      const insertedAi = await withTransaction(async client => {
        if (aiReply.quota.kind === 'coin_analysis') {
          aiReply.quota = await tryConsumeCoinAnalysisSlot(client, user.id, aiReply.quota);
          if (!aiReply.quota.consumed) {
            aiReply.content = quotaExhaustedReply(language, aiReply.quota);
            aiReply.provider = 'SYSTEM_QUOTA';
            aiReply.model = 'daily-analysis';
          }
        }
        return client.query<SupportMessageRow>(
          `INSERT INTO public.support_messages (conversation_id, sender_role, content, ai_provider, ai_model)
           VALUES ($1, 'AI', $2, $3, $4)
           RETURNING id::TEXT, conversation_id::TEXT, sender_role, sender_user_id::int,
                     content, ai_provider, ai_model, created_at::TEXT`,
          [conversation.id, aiReply.content, aiReply.provider, aiReply.model],
        );
      });
      if (insertedAi.rows[0]) createdMessages.push(insertedAi.rows[0]);

      return NextResponse.json(
        { ok: true, createdMessages, coinQuota: aiReply.quota },
        { headers: noStore },
      );
    }

    return NextResponse.json(
      { ok: true, createdMessages },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('[POST /api/support/messages]', error);
    return NextResponse.json({ error: 'Unable to send support message.' }, { status: 503, headers: noStore });
  }
}
