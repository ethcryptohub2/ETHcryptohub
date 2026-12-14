import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const pool = db.authPool ?? db.pool;
import { encryptSquareCredential, maskSquareCredential } from '../../../../../lib/social-automation/credential-store';

export const runtime = 'nodejs';

export async function GET() {
  try {
    await requireAdmin();
    const client = await pool().connect();
    try {
      const result = await client.query(
        'SELECT encrypted_key, key_masked, key_last4, updated_at FROM public.square_credentials WHERE id=1',
      );
      const row = result.rows[0];
      return NextResponse.json({
        ok: true,
        configured: Boolean(row?.encrypted_key),
        maskedKey: row?.key_masked || '(not configured)',
        updatedAt: row?.updated_at ?? null,
      }, { headers: { 'Cache-Control': 'no-store' } });
    } finally {
      client.release();
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Credential status unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}

export async function PUT(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({ apiKey: z.string().trim().min(10).max(500) }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: 'A valid OpenAPI key is required.' }, { status: 422 });
    const encrypted = encryptSquareCredential(parsed.data.apiKey);
    const masked = maskSquareCredential(parsed.data.apiKey);
    await pool().connect().then(async (client) => {
      try {
        await client.query(
          `INSERT INTO public.square_credentials(id,encrypted_key,key_last4,key_masked,updated_at,updated_by_user_id)
           VALUES (1,$1,$2,$3,NOW(),$4)
           ON CONFLICT(id) DO UPDATE SET encrypted_key=EXCLUDED.encrypted_key,key_last4=EXCLUDED.key_last4,
           key_masked=EXCLUDED.key_masked,updated_at=NOW(),updated_by_user_id=EXCLUDED.updated_by_user_id`,
          [encrypted, parsed.data.apiKey.slice(-4), masked, admin.id],
        );
        await client.query(
          `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
           VALUES ($1,'CREDENTIAL_REPLACED','{"credential":"masked"}'::JSONB)`,
          [admin.id],
        );
      } finally {
        client.release();
      }
    });
    return NextResponse.json({ ok: true, maskedKey: masked });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Credential could not be saved.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}

export async function DELETE(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO public.square_credentials(id,encrypted_key,key_last4,key_masked,updated_at,updated_by_user_id)
         VALUES (1,'','','',NOW(),$1)
         ON CONFLICT(id) DO UPDATE SET encrypted_key='',key_last4='',key_masked='',
           updated_at=NOW(),updated_by_user_id=EXCLUDED.updated_by_user_id`,
        [admin.id],
      );
      await client.query(
        `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
         VALUES ($1,'CREDENTIAL_REMOVED','{"credential":"removed"}'::JSONB)`,
        [admin.id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Credential could not be removed.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
