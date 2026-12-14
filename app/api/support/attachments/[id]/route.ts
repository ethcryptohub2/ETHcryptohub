import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireUser } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;
import { ensureSupportSchema } from '../../../../../lib/support/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: 'Invalid attachment ID.' }, { status: 400 });
    }
    await ensureSupportSchema();
    const res = await query<{
      user_id: number;
      mime_type: string;
      file_name: string;
      image_data: Buffer;
    }>(
      `SELECT user_id::int, mime_type, file_name, image_data
         FROM public.support_attachments
        WHERE id = $1::uuid
        LIMIT 1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return NextResponse.json({ error: 'Attachment not found.' }, { status: 404 });
    }
    if (row.user_id !== user.id && user.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
    }
    return new NextResponse(new Uint8Array(row.image_data), {
      headers: {
        'Content-Type': row.mime_type,
        'Content-Disposition': `inline; filename="${row.file_name.replace(/"/g, '')}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'Attachment unavailable.' }, { status: 503 });
  }
}
