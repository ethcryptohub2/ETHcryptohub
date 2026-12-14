import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export async function GET() {
  try {
    await requireAdmin();
    const [credential, quota] = await Promise.all([
      query<{ encrypted_key: string; key_masked: string }>(
        `SELECT encrypted_key,key_masked FROM public.square_credentials WHERE id=1`,
      ),
      query(`SELECT daily_post_limit,daily_media_limit FROM public.square_settings WHERE id=1`),
    ]);
    const configured = Boolean(credential.rows[0]?.encrypted_key);
    return NextResponse.json({
      ok: true,
      status: configured ? 'CONFIGURED_UNVERIFIED' : 'NOT_CONFIGURED',
      credentialConfigured: configured,
      maskedKey: credential.rows[0]?.key_masked ?? '(not configured)',
      publishAccessVerified: false,
      externalConnectionTestPerformed: false,
      limits: quota.rows[0] ?? null,
      explanation: 'The documented OpenAPI contract provides no non-mutating connection test; no public post was created.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square configuration validation is unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
