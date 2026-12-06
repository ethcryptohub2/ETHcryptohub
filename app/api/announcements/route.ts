import { NextResponse } from 'next/server';
import { AuthError, requireUser } from '../../../lib/auth';
import { FlashMessagingError, getPendingUserAnnouncements } from '../../../lib/flash-messaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

/**
 * GET /api/announcements — returns pending eligible flash announcements for the signed-in user ONLY.
 * Intentionally accessible to ALL authenticated active users including expired-subscription accounts.
 */
export async function GET() {
  try {
    const user = await requireUser();
    const announcements = await getPendingUserAnnouncements(user.id);
    return NextResponse.json({ data: { announcements } }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError || error instanceof FlashMessagingError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('Customer flash announcements GET failed:', error instanceof Error ? error.message : 'Unknown error');
    return NextResponse.json(
      { error: 'Announcements are temporarily unavailable.' },
      { status: 503, headers: noStore },
    );
  }
}
