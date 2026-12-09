import { NextResponse } from 'next/server';
import { currentUser } from '../../../lib/auth';
import { currentSmartExitIntelligence } from '../../../lib/smart-exit-intelligence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const user = await currentUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }
  const snapshot = currentSmartExitIntelligence();
  return NextResponse.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
}
