import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { createAdminReadLimiter } from '../../../../../lib/admin-read-rate-limit';
import {
  DEFAULT_EXPIRING_WITHIN_DAYS,
  FlashMessagingError,
  previewTargetRecipients,
  TARGET_MODES,
} from '../../../../../lib/flash-messaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };
const allowRead = createAdminReadLimiter();

export async function GET(request: NextRequest) {
  try {
    const admin = await requireAdmin();
    if (!allowRead(admin.id)) {
      return NextResponse.json(
        { error: 'Too many recipient preview requests. Wait a minute and retry.' },
        { status: 429, headers: noStore },
      );
    }

    const rawParams = Object.fromEntries(request.nextUrl.searchParams);
    const parsed = z
      .object({
        targetMode: z.enum(TARGET_MODES).default('ALL_USERS'),
        expiringWithinDays: z.coerce.number().int().min(1).max(30).default(DEFAULT_EXPIRING_WITHIN_DAYS),
        search: z.string().trim().max(120).default(''),
        page: z.coerce.number().int().min(1).max(10_000).default(1),
        pageSize: z.coerce.number().int().min(1).max(50).default(20),
        selectedIds: z.string().max(10_000).optional(),
      })
      .safeParse(rawParams);

    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid recipient preview filters.' }, { status: 422, headers: noStore });
    }

    let selectedUserIds: number[] = [];
    if (parsed.data.selectedIds) {
      selectedUserIds = parsed.data.selectedIds
        .split(',')
        .map((part) => Number(part.trim()))
        .filter((num) => Number.isSafeInteger(num) && num > 0)
        .slice(0, 5000);
    }

    const data = await previewTargetRecipients({
      targetMode: parsed.data.targetMode,
      expiringWithinDays: parsed.data.expiringWithinDays,
      search: parsed.data.search,
      page: parsed.data.page,
      pageSize: parsed.data.pageSize,
      selectedUserIds,
    });

    return NextResponse.json({ data }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError || error instanceof FlashMessagingError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('Admin announcement recipients API error:', error instanceof Error ? error.message : 'Unknown error');
    return NextResponse.json(
      { error: 'Recipient preview is unavailable.' },
      { status: 503, headers: noStore },
    );
  }
}
