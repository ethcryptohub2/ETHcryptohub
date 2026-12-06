import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireUser } from '../../../../../lib/auth';
import { guardedPost } from '../../../../../lib/http';
import {
  FlashMessagingError,
  RECEIPT_EVENTS,
  recordAnnouncementReceipt,
} from '../../../../../lib/flash-messaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

const receiptSchema = z
  .object({
    event: z.enum(RECEIPT_EVENTS),
  })
  .strict();

/**
 * POST /api/announcements/[id]/receipt — records DELIVERED / SEEN / DISMISSED / CTA_CLICKED
 * for the authenticated user ONLY. Enforces strict cross-user & eligibility isolation.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const csrfBlocked = guardedPost(request);
  if (csrfBlocked) return csrfBlocked;

  try {
    const user = await requireUser();
    const { id } = await params;
    const rawBody: unknown = await request.json().catch(() => null);
    const parsed = receiptSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid announcement receipt event.' }, { status: 422, headers: noStore });
    }

    const receipt = await recordAnnouncementReceipt({
      announcementId: id,
      userId: user.id,
      event: parsed.data.event,
    });

    return NextResponse.json({ data: { receipt } }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError || error instanceof FlashMessagingError) {
      return NextResponse.json(
        {
          error: error.message,
          ...(error instanceof FlashMessagingError ? { code: error.code } : {}),
        },
        { status: error.status, headers: noStore },
      );
    }
    console.error('Customer announcement receipt POST failed:', error instanceof Error ? error.message : 'Unknown error');
    return NextResponse.json(
      { error: 'Could not record announcement receipt.' },
      { status: 503, headers: noStore },
    );
  }
}
