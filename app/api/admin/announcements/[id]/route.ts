import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { createAdminReadLimiter } from '../../../../../lib/admin-read-rate-limit';
import { guardedPost } from '../../../../../lib/http';
import {
  ANNOUNCEMENT_CATEGORIES,
  deactivateAnnouncement,
  FlashMessagingError,
  getAdminAnnouncementDetail,
  publishAnnouncement,
  TARGET_MODES,
  updateAnnouncementDraft,
} from '../../../../../lib/flash-messaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };
const allowRead = createAdminReadLimiter();

const patchSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('update'),
      title: z.string().max(500),
      body: z.string().max(4000),
      category: z.enum(ANNOUNCEMENT_CATEGORIES),
      ctaLabel: z.string().max(120).nullable().optional(),
      ctaPath: z.string().max(240).nullable().optional(),
      targetMode: z.enum(TARGET_MODES),
      expiringWithinDays: z.number().int().min(1).max(30).optional(),
      expiresAt: z.string().max(80).nullable().optional(),
      recipientUserIds: z.array(z.number().int().positive()).max(5000).optional(),
    })
    .strict(),
  z.object({ action: z.literal('publish') }).strict(),
  z
    .object({
      action: z.literal('deactivate'),
      reason: z.string().max(300).nullable().optional(),
    })
    .strict(),
]);

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof AuthError || error instanceof FlashMessagingError) {
    return NextResponse.json(
      {
        error: error.message,
        ...(error instanceof FlashMessagingError ? { code: error.code } : {}),
      },
      { status: error.status, headers: noStore },
    );
  }
  console.error('Admin announcement detail API error:', error instanceof Error ? error.message : 'Unknown error');
  return NextResponse.json({ error: fallback }, { status: 503, headers: noStore });
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireAdmin();
    if (!allowRead(admin.id)) {
      return NextResponse.json(
        { error: 'Too many announcement requests. Wait a minute and retry.' },
        { status: 429, headers: noStore },
      );
    }
    const { id } = await params;
    const data = await getAdminAnnouncementDetail(id);
    return NextResponse.json({ data }, { headers: noStore });
  } catch (error) {
    return errorResponse(error, 'Announcement details are unavailable.');
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const csrfBlocked = guardedPost(request);
  if (csrfBlocked) return csrfBlocked;

  try {
    const admin = await requireAdmin();
    const { id } = await params;
    const rawBody: unknown = await request.json().catch(() => null);
    const parsed = patchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid announcement update request.' }, { status: 422, headers: noStore });
    }

    const action = parsed.data;
    if (action.action === 'update') {
      const updated = await updateAnnouncementDraft(id, admin.id, action);
      return NextResponse.json({ data: updated }, { headers: noStore });
    }
    if (action.action === 'publish') {
      const published = await publishAnnouncement(id, admin.id);
      return NextResponse.json({ data: published }, { headers: noStore });
    }

    const deactivated = await deactivateAnnouncement(id, admin.id, action.reason ?? null);
    return NextResponse.json({ data: deactivated }, { headers: noStore });
  } catch (error) {
    return errorResponse(error, 'Could not update announcement.');
  }
}
