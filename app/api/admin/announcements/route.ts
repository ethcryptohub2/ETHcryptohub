import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { createAdminReadLimiter } from '../../../../lib/admin-read-rate-limit';
import { guardedPost } from '../../../../lib/http';
import {
  ANNOUNCEMENT_CATEGORIES,
  ANNOUNCEMENT_STATUSES,
  createAnnouncementDraft,
  FlashMessagingError,
  listAdminAnnouncements,
  requestAiDraftHelper,
  TARGET_MODES,
} from '../../../../lib/flash-messaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };
const allowRead = createAdminReadLimiter();

const createDraftSchema = z
  .object({
    action: z.literal('create').optional(),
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
  .strict();

const aiDraftSchema = z
  .object({
    action: z.literal('ai_draft'),
    category: z.enum(ANNOUNCEMENT_CATEGORIES),
    goal: z.string().max(300).optional(),
    announcementId: z.string().regex(/^\d{1,20}$/).optional(),
  })
  .strict();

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
  console.error('Admin flash announcements API error:', error instanceof Error ? error.message : 'Unknown error');
  return NextResponse.json({ error: fallback }, { status: 503, headers: noStore });
}

export async function GET(request: NextRequest) {
  try {
    const admin = await requireAdmin();
    if (!allowRead(admin.id)) {
      return NextResponse.json(
        { error: 'Too many announcement requests. Wait a minute and retry.' },
        { status: 429, headers: noStore },
      );
    }

    const parsed = z
      .object({
        status: z.enum(['ALL', ...ANNOUNCEMENT_STATUSES]).default('ALL'),
        category: z.enum(['ALL', ...ANNOUNCEMENT_CATEGORIES]).default('ALL'),
        search: z.string().trim().max(120).default(''),
        page: z.coerce.number().int().min(1).max(10_000).default(1),
        pageSize: z.coerce.number().int().min(1).max(50).default(20),
      })
      .safeParse(Object.fromEntries(request.nextUrl.searchParams));

    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid announcement filters.' }, { status: 422, headers: noStore });
    }

    const data = await listAdminAnnouncements(parsed.data);
    return NextResponse.json({ data }, { headers: noStore });
  } catch (error) {
    return errorResponse(error, 'Flash announcements are unavailable. Ensure the migration is applied.');
  }
}

export async function POST(request: NextRequest) {
  const csrfBlocked = guardedPost(request);
  if (csrfBlocked) return csrfBlocked;

  try {
    const admin = await requireAdmin();
    const rawBody: unknown = await request.json().catch(() => null);
    if (!rawBody || typeof rawBody !== 'object') {
      return NextResponse.json({ error: 'Invalid request payload.' }, { status: 400, headers: noStore });
    }

    if ('action' in rawBody && (rawBody as { action?: unknown }).action === 'ai_draft') {
      const parsedAi = aiDraftSchema.safeParse(rawBody);
      if (!parsedAi.success) {
        return NextResponse.json({ error: 'Invalid AI draft request.' }, { status: 422, headers: noStore });
      }
      const result = await requestAiDraftHelper({
        adminUserId: admin.id,
        category: parsedAi.data.category,
        goal: parsedAi.data.goal,
        announcementId: parsedAi.data.announcementId,
      });
      return NextResponse.json({ data: result }, { headers: noStore });
    }

    const parsedCreate = createDraftSchema.safeParse(rawBody);
    if (!parsedCreate.success) {
      return NextResponse.json({ error: 'Invalid announcement draft payload.' }, { status: 422, headers: noStore });
    }

    const created = await createAnnouncementDraft(admin.id, parsedCreate.data);
    return NextResponse.json({ data: created }, { status: 201, headers: noStore });
  } catch (error) {
    return errorResponse(error, 'Could not process flash announcement request.');
  }
}
