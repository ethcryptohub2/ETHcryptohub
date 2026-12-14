import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireUser } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../../lib/http';
import {
  SUPPORT_ALLOWED_MIME_TYPES,
  SUPPORT_MAX_ATTACHMENT_BYTES,
  detectVerifiedImageMime,
  getOrCreateActiveConversation,
  getSupportAccessState,
} from '../../../../lib/support/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) {
    return NextResponse.json({ error: 'Refresh and retry.' }, { status: 403, headers: noStore });
  }
  try {
    const user = await requireUser();
    const access = await getSupportAccessState(user.id);
    if (!access.effectiveEnabled) {
      return NextResponse.json(
        { error: 'Customer support attachments are disabled for your account.' },
        { status: 403, headers: noStore },
      );
    }

    const formData = await request.formData().catch(() => null);
    const file = formData?.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'An image file is required.' }, { status: 400, headers: noStore });
    }
    if (file.size <= 0 || file.size > SUPPORT_MAX_ATTACHMENT_BYTES) {
      return NextResponse.json({ error: 'Image size must be between 1 byte and 5 MB.' }, { status: 400, headers: noStore });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const verifiedMime = detectVerifiedImageMime(buffer);
    if (!verifiedMime || !SUPPORT_ALLOWED_MIME_TYPES.has(verifiedMime)) {
      return NextResponse.json(
        { error: 'Unsupported image format. Allowed: PNG, JPEG, WEBP, GIF.' },
        { status: 400, headers: noStore },
      );
    }

    const conversation = await getOrCreateActiveConversation(user.id);
    const safeName = (file.name || 'screenshot.png').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    const inserted = await query<{
      id: string;
      file_name: string;
      mime_type: string;
      size_bytes: number;
      created_at: string;
    }>(
      `INSERT INTO public.support_attachments (conversation_id, user_id, file_name, mime_type, size_bytes, image_data)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id::TEXT, file_name, mime_type, size_bytes::int, created_at::TEXT`,
      [conversation.id, user.id, safeName, verifiedMime, buffer.length, buffer],
    );

    const row = inserted.rows[0]!;
    return NextResponse.json(
      {
        ok: true,
        attachment: {
          id: row.id,
          fileName: row.file_name,
          mimeType: row.mime_type,
          sizeBytes: row.size_bytes,
          url: `/api/support/attachments/${row.id}`,
          createdAt: row.created_at,
        },
      },
      { status: 201, headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('[POST /api/support/attachments]', error);
    return NextResponse.json({ error: 'Unable to upload attachment.' }, { status: 503, headers: noStore });
  }
}
