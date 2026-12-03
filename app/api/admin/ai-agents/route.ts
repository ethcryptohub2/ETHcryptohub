import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { validCsrf } from '../../../../lib/http';
import { pool, query } from '../../../../lib/db';
import {
  agentSchema,
  agentUpdateSchema,
} from '../../../../lib/ai/agent-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function response(data: unknown, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function GET() {
  try {
    await requireAdmin();

    const result = await query(`
      SELECT a.id, a.agent_name AS "agentName",
        a.agent_role AS "agentRole",
        a.provider_id::text AS "providerId",
        a.priority, a.enabled,
        COALESCE(a.schedule_interval_seconds,900) AS "scheduleIntervalSeconds",
        COALESCE(a.quota_daily,20) AS "quotaDaily",
        a.last_run_at::text AS "lastRunAt",
        a.last_heartbeat_at::text AS "lastHeartbeatAt",
        a.last_status AS "lastStatus",
        a.last_error AS "lastError",
        p.provider_name AS "providerName",
        COALESCE(p.enabled, false) AS "providerEnabled"
      FROM public.ai_advisory_agents a
      LEFT JOIN public.ai_provider_configs p
        ON p.id = a.provider_id
      ORDER BY a.priority, a.id
    `);

    return response({
      ok: true,
      mode: 'OFFLINE_CONFIGURATION',
      agents: result.rows,
    });
  } catch (error) {
    return response({
      error: error instanceof AuthError
        ? 'Admin only' : 'Agent storage unavailable',
    }, error instanceof AuthError ? 403 : 503);
  }
}

async function save(request: NextRequest, update: boolean) {
  try {
    const admin = await requireAdmin();

    if (!await validCsrf(request)) {
      return response({ error: 'Invalid CSRF' }, 403);
    }

    const body = await request.json().catch(() => null);
    const parsed = update
      ? agentUpdateSchema.safeParse(body)
      : agentSchema.safeParse(body);

    if (!parsed.success) {
      return response({ error: 'Invalid agent configuration' }, 400);
    }

    const data = parsed.data;
    const id = 'id' in data ? Number(data.id) : null;
    const db = await pool().connect();
    let discard = false;

    try {
      await db.query('BEGIN');
      await db.query("SET LOCAL lock_timeout = '3s'");

      if (data.providerId !== null) {
        const provider = await db.query(
          'SELECT id FROM public.ai_provider_configs WHERE id=$1 FOR KEY SHARE',
          [data.providerId],
        );

        if (!provider.rowCount) {
          await db.query('ROLLBACK');
          return response({ error: 'Provider not found' }, 404);
        }
      }

      const previous = update
        ? await db.query(
          'SELECT * FROM public.ai_advisory_agents WHERE id=$1 FOR UPDATE',
          [id],
        )
        : null;

      if (update && !previous?.rowCount) {
        await db.query('ROLLBACK');
        return response({ error: 'Agent not found' }, 404);
      }

      const values = [
        data.agentName,
        data.agentRole,
        data.providerId,
        data.priority,
        data.enabled,
        admin.id,
        data.scheduleIntervalSeconds,
        data.quotaDaily,
      ];

      const result = update
        ? await db.query(`
          UPDATE public.ai_advisory_agents
          SET agent_name=$1, agent_role=$2,
              provider_id=$3, priority=$4,
              enabled=$5, updated_by=$6,
              schedule_interval_seconds=$7,
              quota_daily=$8,
              updated_at=NOW()
          WHERE id=$9 RETURNING *
        `, [...values, id])
        : await db.query(`
          INSERT INTO public.ai_advisory_agents
            (agent_name, agent_role, provider_id,
             priority, enabled, created_by, updated_by,
             schedule_interval_seconds, quota_daily)
          VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8)
          RETURNING *
        `, values);

      const row = result.rows[0];

      await db.query(`
        INSERT INTO public.ai_advisory_agent_audit
          (agent_id, admin_user_id, action,
           previous_values, new_values)
        VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)
      `, [
        row.id,
        admin.id,
        update ? 'UPDATED' : 'CREATED',
        JSON.stringify(previous?.rows[0] ?? {}),
        JSON.stringify(row),
      ]);

      await db.query('COMMIT');

      return response({ ok: true, id: row.id });
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {
        discard = true;
      });

      if ((error as { code?: string }).code === '23505') {
        return response({ error: 'Agent name already exists' }, 409);
      }

      return response({ error: 'Agent save failed' }, 503);
    } finally {
      db.release(discard);
    }
  } catch (error) {
    return response({
      error: error instanceof AuthError
        ? 'Admin only' : 'Agent service unavailable',
    }, error instanceof AuthError ? 403 : 503);
  }
}

export function POST(request: NextRequest) {
  return save(request, false);
}

export function PATCH(request: NextRequest) {
  return save(request, true);
}