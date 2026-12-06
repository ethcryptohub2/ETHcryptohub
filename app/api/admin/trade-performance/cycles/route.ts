import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import {
  activateFreshTradingCycle,
  getTradingCyclesReport,
  TradingCycleError,
  type TradingCycleEnvironment,
} from '../../../../../lib/trading-cycles';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store, max-age=0' };

const activateSchema = z.object({
  action: z.literal('ACTIVATE_FRESH_CYCLE'),
  environment: z.enum(['DEMO', 'TESTNET']).default('DEMO'),
  label: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(1000).optional(),
  manualBackupConfirmed: z.boolean(),
  ownerApprovalConfirmed: z.boolean(),
  acknowledgeOpenPositionsPreserved: z.boolean().optional(),
  confirmationPhrase: z.string().trim().min(1).max(100),
}).strict();

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();

    const envParam = (request.nextUrl.searchParams.get('environment') ?? 'DEMO').trim().toUpperCase();
    if (envParam !== 'DEMO' && envParam !== 'TESTNET') {
      return NextResponse.json({ error: 'Invalid cycle environment.' }, { status: 422, headers: noStore });
    }

    const cycleIdRaw = request.nextUrl.searchParams.get('cycleId');
    let cycleId: number | undefined;
    if (cycleIdRaw !== null && cycleIdRaw.trim() !== '') {
      const parsed = Number(cycleIdRaw);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return NextResponse.json({ error: 'Invalid cycleId filter.' }, { status: 422, headers: noStore });
      }
      cycleId = parsed;
    }

    const report = await getTradingCyclesReport({
      environment: envParam as TradingCycleEnvironment,
      cycleId,
    });

    return NextResponse.json({ data: report }, { headers: noStore });
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('Error fetching trading cycles report:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Trading cycles report unavailable.' },
      { status: 503, headers: noStore },
    );
  }
}

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) {
    return NextResponse.json(
      { error: 'Invalid or missing CSRF token. Refresh and retry.' },
      { status: 403, headers: noStore },
    );
  }

  try {
    const admin = await requireAdmin();
    const body = await request.json().catch(() => null);
    const parsed = activateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid fresh trading cycle activation payload.', issues: parsed.error.flatten() },
        { status: 400, headers: noStore },
      );
    }

    const result = await activateFreshTradingCycle({
      environment: parsed.data.environment,
      adminUserId: admin.id,
      label: parsed.data.label,
      notes: parsed.data.notes,
      manualBackupConfirmed: parsed.data.manualBackupConfirmed,
      ownerApprovalConfirmed: parsed.data.ownerApprovalConfirmed,
      acknowledgeOpenPositionsPreserved: parsed.data.acknowledgeOpenPositionsPreserved,
      confirmationPhrase: parsed.data.confirmationPhrase,
    });

    return NextResponse.json({ data: result }, { status: 201, headers: noStore });
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    if (error instanceof TradingCycleError) {
      return NextResponse.json(
        { error: error.message, code: error.code, blockers: error.blockers },
        { status: error.status, headers: noStore },
      );
    }
    console.error('Error activating fresh trading cycle:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Fresh trading cycle activation failed.' },
      { status: 500, headers: noStore },
    );
  }
}
