import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const pool = db.authPool ?? db.pool;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const schema = z.object({ enabled: z.boolean() }).strict();

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });

  try {
    const admin = await requireAdmin();
    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: 'Invalid Auto Posting value.' }, { status: 422 });

    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{
        master_auto_trigger: boolean;
        emergency_stop: boolean;
        publishing_mode: string;
        applied_template_version: number;
      }>(
        `SELECT master_auto_trigger, emergency_stop, publishing_mode, applied_template_version
           FROM public.square_settings
          WHERE id=1
          FOR UPDATE`,
      );
      const settings = current.rows[0];
      if (!settings) {
        await client.query('ROLLBACK');
        return NextResponse.json({ error: 'Square settings are unavailable.' }, { status: 503 });
      }
      if (parsed.data.enabled && settings.emergency_stop) {
        await client.query('ROLLBACK');
        return NextResponse.json({ error: 'Disable Emergency Stop before enabling Auto Posting.' }, { status: 409 });
      }
      if (parsed.data.enabled && settings.publishing_mode !== 'AUTOMATIC_PUBLIC_POSTING') {
        await client.query('ROLLBACK');
        return NextResponse.json({ error: 'Select Automatic Public Posting mode before enabling Auto Posting.' }, { status: 409 });
      }

      let nextVersion = settings.applied_template_version;
      if (settings.master_auto_trigger !== parsed.data.enabled) {
        const updated = await client.query<{ applied_template_version: number }>(
          `UPDATE public.square_settings
              SET master_auto_trigger=$1,
                  applied_template_version=applied_template_version+1,
                  updated_at=NOW()
            WHERE id=1
            RETURNING applied_template_version`,
          [parsed.data.enabled],
        );
        if (updated.rowCount !== 1) throw new Error('Square settings changed before Auto Posting could be saved.');
        nextVersion = updated.rows[0]!.applied_template_version;
      }

      await client.query(
        `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
         VALUES ($1,'AUTO_POSTING_TOGGLED',$2::JSONB)`,
        [admin.id, JSON.stringify({
          enabled: parsed.data.enabled,
          settingsVersion: nextVersion,
          previousEnabled: settings.master_auto_trigger,
        })],
      );
      await client.query('COMMIT');
      return NextResponse.json({
        ok: true,
        settings: {
          master_auto_trigger: parsed.data.enabled,
          emergency_stop: settings.emergency_stop,
          publishing_mode: settings.publishing_mode,
          applied_template_version: nextVersion,
        },
      });
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Square Auto Posting rollback failed.', rollbackError);
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Square Auto Posting could not be updated.', error);
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Auto Posting could not be updated.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
