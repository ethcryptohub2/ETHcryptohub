import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { validCsrf } from '../../../../lib/http';
import { pool, query } from '../../../../lib/db';
import {
  agentSchema,
  agentUpdateSchema,
} from '../../../../lib/ai/agent-config';
import {
  computeAgentRuntimeOverview,
  type AgentRow,
  type SupervisorControlRow,
} from '../../../../lib/ai/agent-runtime';
import type { RuntimeProviderRow } from '../../../../lib/ai/provider-runtime-factory';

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

    const [result, controlsRes, providersRes, runsTodayRes] = await Promise.all([
      query<AgentRow & {
        providerName: string | null;
        providerEnabled: boolean;
        providerModel: string | null;
      }>(`
        SELECT a.id, a.agent_name,
          a.agent_role,
          a.provider_id,
          a.priority, a.enabled,
          COALESCE(a.schedule_interval_seconds, 900) AS schedule_interval_seconds,
          COALESCE(a.quota_daily, 20) AS quota_daily,
          a.last_run_at::text AS last_run_at,
          a.last_heartbeat_at::text AS last_heartbeat_at,
          a.last_status,
          a.last_error,
          p.provider_name AS "providerName",
          COALESCE(p.enabled, false) AS "providerEnabled",
          p.model_name AS "providerModel"
        FROM public.ai_advisory_agents a
        LEFT JOIN public.ai_provider_configs p
          ON p.id = a.provider_id
        ORDER BY a.priority, a.id
      `),
      query<SupervisorControlRow>(
        `SELECT emergency_stop, external_calls_enabled, execution_mode,
                primary_provider_id, daily_request_limit, daily_token_limit,
                daily_spend_limit_usd, max_output_tokens, request_timeout_ms
           FROM public.ai_supervisor_settings
          WHERE singleton_id = TRUE`,
      ).catch(() => ({ rows: [] as SupervisorControlRow[] })),
      query<RuntimeProviderRow>(
        `SELECT id, provider_type, api_base_url, model_name, api_version, enabled,
                priority, timeout_ms, cooldown_ms, failures_before_open,
                daily_request_limit, daily_token_limit, is_free_tier,
                free_eligibility_verified, monthly_cost_limit_usd, max_output_tokens
           FROM public.ai_provider_configs`,
      ).catch(() => ({ rows: [] as RuntimeProviderRow[] })),
      query<{ agent_id: number; cnt: number }>(
        `SELECT agent_id, COUNT(*)::int AS cnt
           FROM public.ai_advisory_agent_runs
          WHERE started_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
            AND status IN ('OK', 'SUCCESS', 'ERROR', 'FAILED')
          GROUP BY agent_id`,
      ).catch(() => ({ rows: [] as Array<{ agent_id: number; cnt: number }> })),
    ]);

    const runsTodayByAgent = new Map(runsTodayRes.rows.map(r => [r.agent_id, r.cnt]));
    const overview = computeAgentRuntimeOverview({
      settings: controlsRes.rows[0] ?? null,
      providers: providersRes.rows,
      agents: result.rows,
      runsTodayByAgent,
    });
    const statusById = new Map(overview.agents.map(a => [a.id, a]));

    const agents = result.rows.map(row => {
      const rt = statusById.get(row.id);
      return {
        id: row.id,
        agentName: row.agent_name,
        agentRole: row.agent_role,
        providerId: row.provider_id !== null && row.provider_id !== undefined ? String(row.provider_id) : null,
        providerName: row.providerName,
        providerEnabled: row.providerEnabled,
        providerModel: row.providerModel,
        priority: row.priority,
        enabled: row.enabled,
        scheduleIntervalSeconds: row.schedule_interval_seconds,
        quotaDaily: row.quota_daily,
        runsToday: rt?.runsToday ?? 0,
        runtimeStatus: rt?.runtimeStatus ?? 'DISABLED',
        runtimeReason: rt?.runtimeReason ?? '',
        lastRunAt: row.last_run_at,
        lastHeartbeatAt: row.last_heartbeat_at,
        lastStatus: row.last_status,
        lastError: row.last_error,
      };
    });

    return response({
      ok: true,
      mode: overview.mode,
      runtimeConnected: overview.runtimeConnected,
      runtimeReason: overview.runtimeReason,
      agents,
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