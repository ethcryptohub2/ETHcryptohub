import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireUser } from '../../../lib/auth';
import {
  isBinanceCredentialStorageAllowed,
  isBinanceSignedReadAllowed,
} from '../../../lib/binance-demo-access';
import { BinanceFuturesError, isTradingEnvironment, testBinanceEnvironment } from '../../../lib/binance-futures';
import { encryptCredential, isCredentialEncryptionConfigured } from '../../../lib/binance-credentials';
import * as db from '../../../lib/db';
const query = db.authQuery ?? db.query;
import { validCsrf } from '../../../lib/http';
import { requireLiveEligibility, LiveAccessError } from '../../../lib/live-trading-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };
const blocked = {
  SCHEMA_BLOCKED: 'Binance credentials are unavailable until the database migration for credential environment confirmation is approved and applied.',
  ENCRYPTION_BLOCKED: 'Binance credentials are unavailable until an administrator verifies server-side encryption configuration.',
  ADMIN_APPROVAL_REQUIRED: 'Binance credential changes are disabled pending separate administrator approval.',
  SIGNED_READ_BLOCKED: 'Binance account verification is disabled pending separate provider-specific approval.',
} as const;
type BlockedCode = keyof typeof blocked;
const environmentSchema = z.enum(['DEMO', 'LIVE']);
const apiCredential = z.string().trim().regex(/^[A-Za-z0-9]{20,128}$/);
const requestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save'),
    environment: environmentSchema,
    apiKey: apiCredential,
    apiSecret: apiCredential,
    confirmCredentialEnvironment: z.literal(true),
  }).strict(),
  z.object({ action: z.literal('remove'), environment: environmentSchema }).strict(),
  z.object({ action: z.literal('test'), environment: environmentSchema }).strict(),
]);

async function storageBlock(environment: string): Promise<BlockedCode | undefined> {
  const readiness = await query<{ ready: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'binance_api_credentials'
          AND column_name = 'environment_confirmed' AND data_type = 'boolean'
     ) AS ready`,
  );
  if (!readiness.rows[0]?.ready) return 'SCHEMA_BLOCKED';
  if (!isCredentialEncryptionConfigured()) return 'ENCRYPTION_BLOCKED';
  if (!isBinanceCredentialStorageAllowed(environment)) {
    return 'ADMIN_APPROVAL_REQUIRED';
  }
}

function blockedResponse(code: BlockedCode) {
  return NextResponse.json({ code, error: blocked[code] }, { status: 503, headers: noStore });
}

function errorResponse(reason: unknown) {
  if (reason instanceof LiveAccessError) {
    return NextResponse.json({ code: reason.code, error: reason.message }, { status: reason.status, headers: noStore });
  }
  if (reason instanceof AuthError) {
    return NextResponse.json({ error: reason.message }, { status: reason.status, headers: noStore });
  }
  if (reason && typeof reason === 'object' && 'code' in reason && (reason.code === '42P01' || reason.code === '42703')) {
    return blockedResponse('SCHEMA_BLOCKED');
  }
  if (reason instanceof BinanceFuturesError) {
    return NextResponse.json({ error: 'Binance account verification failed. Check the selected environment and key permissions.' }, {
      status: reason.status, headers: noStore,
    });
  }
  return NextResponse.json({ error: 'Binance credentials are currently unavailable. Try again later or contact an administrator.' }, {
    status: 503, headers: noStore,
  });
}

export async function GET(request: NextRequest) {
  try {
    const user = await requireUser();
    const requested = request.nextUrl.searchParams.get('environment') ?? 'DEMO';
    if (!isTradingEnvironment(requested)) return NextResponse.json({ error: 'Invalid Binance environment.' }, { status: 422 });
    if (requested === 'LIVE') await requireLiveEligibility(user.id);
    if ('headers' in request && process.env.SMARTEXIT_BACKEND_URL?.trim()) {
      const { forwardRequestToBackend, shouldForwardToBackend } = await import('../../../lib/backend-proxy');
      if (shouldForwardToBackend()) {
        const forwarded = await forwardRequestToBackend(
          request,
          `${request.nextUrl.pathname}${request.nextUrl.search}`,
        );
        if (forwarded) return forwarded;
      }
    }
    const reason = await storageBlock(requested);
    if (reason) return blockedResponse(reason);
    const result = await query<{ environment_confirmed: boolean; updated_at: string }>(
      'SELECT environment_confirmed, updated_at FROM public.binance_api_credentials WHERE user_id = $1 AND environment = $2',
      [user.id, requested],
    );
    let lastVerifiedAt: string | null = null;
    if (result.rows[0]?.environment_confirmed) {
      const verified = await query<{ last_verified_at: string | null }>(
        `SELECT last_verified_at FROM public.exchange_api_credentials WHERE user_id = $1 AND exchange = 'BINANCE' AND environment = $2`,
        [user.id, requested],
      ).catch(() => ({ rows: [] as Array<{ last_verified_at: string | null }> }));
      lastVerifiedAt = verified.rows[0]?.last_verified_at ?? null;
    }
    return NextResponse.json({
      data: {
        environment: requested,
        configured: result.rows[0]?.environment_confirmed === true,
        environmentConfirmationRequired: Boolean(result.rows[0] && !result.rows[0].environment_confirmed),
        updatedAt: result.rows[0]?.updated_at ?? null,
        lastVerifiedAt,
        signedReadEnabled: isBinanceSignedReadAllowed(requested),
      },
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Refresh and retry.' }, { status: 403 });
  try {
    const user = await requireUser();
    if ('headers' in request && process.env.SMARTEXIT_BACKEND_URL?.trim()) {
      const preview = await request.clone().json().catch(() => null);
      if (preview?.environment === 'LIVE') await requireLiveEligibility(user.id);
      const { forwardRequestToBackend, shouldForwardToBackend } = await import('../../../lib/backend-proxy');
      if (shouldForwardToBackend()) {
        const rawBody = await request.text();
        const forwarded = await forwardRequestToBackend(request, '/api/binance', {
          method: 'POST',
          bodyText: rawBody,
        });
        if (forwarded) return forwarded;
      }
    }
    const body: unknown = await request.json().catch(() => null);
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid Binance credential request. Saving requires valid keys and explicit confirmation of their environment.' }, {
        status: 422, headers: noStore,
      });
    }
    const { action, environment } = parsed.data;
    if (environment === 'LIVE') await requireLiveEligibility(user.id);
    const reason = await storageBlock(environment);
    if (reason) return blockedResponse(reason);
    if (action === 'test' && !isBinanceSignedReadAllowed(environment)) {
      return blockedResponse('SIGNED_READ_BLOCKED');
    }

    if (action === 'remove') {
      await query('DELETE FROM public.binance_api_credentials WHERE user_id = $1 AND environment = $2', [user.id, environment]);
      try {
        await query('DELETE FROM public.exchange_api_credentials WHERE user_id = $1 AND exchange = \'BINANCE\' AND environment = $2', [user.id, environment]);
      } catch {}
      return NextResponse.json({ data: { environment, configured: false } }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'save') {
      const { apiKey, apiSecret } = parsed.data;
      const apiKeyCiphertext = encryptCredential(apiKey);
      const apiSecretCiphertext = encryptCredential(apiSecret);
      try {
        await query(
          `INSERT INTO public.exchange_api_credentials (
             user_id, exchange, environment, api_key_ciphertext, api_secret_ciphertext,
             api_key_suffix, environment_confirmed, last_verified_at, updated_at
           ) VALUES ($1, 'BINANCE', $2, $3, $4, $5, TRUE, NULL, NOW())
           ON CONFLICT (user_id, exchange, environment) DO UPDATE SET
             api_key_ciphertext = EXCLUDED.api_key_ciphertext,
             api_secret_ciphertext = EXCLUDED.api_secret_ciphertext,
             api_key_suffix = EXCLUDED.api_key_suffix,
             environment_confirmed = TRUE,
             last_verified_at = NULL,
             updated_at = NOW()`,
          [user.id, environment, apiKeyCiphertext, apiSecretCiphertext, apiKey.slice(-4)],
        );
      } catch {}
      await query(
        `INSERT INTO public.binance_api_credentials (
           user_id, environment, api_key_ciphertext, api_secret_ciphertext,
           environment_confirmed, updated_at
         )
         VALUES ($1, $2, $3, $4, TRUE, NOW())
         ON CONFLICT (user_id, environment) DO UPDATE SET
           api_key_ciphertext = EXCLUDED.api_key_ciphertext,
           api_secret_ciphertext = EXCLUDED.api_secret_ciphertext,
           environment_confirmed = TRUE,
           updated_at = NOW()`,
        [user.id, environment, apiKeyCiphertext, apiSecretCiphertext],
      );
      return NextResponse.json({ data: { environment, configured: true } }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const result = await testBinanceEnvironment(user.id, environment);
    const verifiedAt = new Date().toISOString();
    try {
      await query(
        `UPDATE public.exchange_api_credentials
            SET last_verified_at = NOW(), updated_at = NOW()
          WHERE user_id = $1 AND exchange = 'BINANCE' AND environment = $2`,
        [user.id, environment],
      );
    } catch {}
    return NextResponse.json({ data: { ...result, lastVerifiedAt: verifiedAt } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}
