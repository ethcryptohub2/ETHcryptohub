import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
import { isDatabaseConfigured } from '../../../../lib/db';
import { commit as cloudflareCommit } from '../../../../cloudflare/revision.js';
const query = db.authQuery ?? db.query;
import { getScannerSyncState } from '../../../../lib/scanner-coins';
import { scannerSyncIsRecent } from '../../../../lib/scanner-snapshot';
import { createAdminReadLimiter } from '../../../../lib/admin-read-rate-limit';
import { getTaskQueueMetrics } from '../../../../lib/ai/task-queue';
import { getWorkerHealthStatus } from '../../../../lib/worker-lease';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const allowRead = createAdminReadLimiter();

type DiagnosticStatus = 'ok' | 'warning' | 'error';
type DiagnosticCheck = {
  id: string;
  label: string;
  status: DiagnosticStatus;
  detail: string;
  recommendation?: string;
};

async function checkDatabase(): Promise<DiagnosticCheck> {
  if (!isDatabaseConfigured()) {
    return {
      id: 'database',
      label: 'Database',
      status: 'error',
      detail: 'Database connection settings are missing.',
      recommendation: 'Configure SUPABASE_DB_URL or SUPABASE_DB_HOST, SUPABASE_DB_USER, and SUPABASE_DB_PASSWORD.',
    };
  }
  try {
    await query('SELECT 1');
    return { id: 'database', label: 'Database', status: 'ok', detail: 'Database connection is responding.' };
  } catch {
    return {
      id: 'database',
      label: 'Database',
      status: 'error',
      detail: 'The application could not query the configured database.',
      recommendation: 'Check the database URL, network access, and Supabase availability.',
    };
  }
}

function checkAuthSecret(): DiagnosticCheck {
  const configured = (process.env.AUTH_SECRET?.length ?? 0) >= 32;
  return {
    id: 'auth',
    label: 'Authentication secret',
    status: configured ? 'ok' : 'error',
    detail: configured ? 'Authentication secret is configured.' : 'Authentication secret is missing or too short.',
    ...(!configured && { recommendation: 'Set AUTH_SECRET to a private value of at least 32 characters, then restart or redeploy.' }),
  };
}

function checkEmail(): DiagnosticCheck {
  const gmailUser = Boolean(process.env.GMAIL_USER?.trim());
  const gmailPassword = Boolean(process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, ''));
  const resendKey = Boolean(process.env.RESEND_API_KEY);
  const mailFrom = Boolean(process.env.MAIL_FROM);
  const configured = (gmailUser && gmailPassword) || (resendKey && mailFrom);
  const partiallyConfigured = gmailUser || gmailPassword || resendKey || mailFrom;
  return {
    id: 'email',
    label: 'Email delivery configuration',
    status: configured ? 'ok' : partiallyConfigured ? 'warning' : 'error',
    detail: configured
      ? 'A supported email provider is configured.'
      : 'No complete email provider configuration was found.',
    ...(!configured && {
      recommendation: 'Set both GMAIL_USER and GMAIL_APP_PASSWORD, or both RESEND_API_KEY and MAIL_FROM.',
    }),
  };
}

function marketConnectivityStatus(): DiagnosticCheck {
  return {
    id: 'binance',
    label: 'Binance market-data API',
    status: 'warning',
    detail: 'Connectivity has not been checked by these diagnostics.',
    recommendation: 'A finite public market check requires separate approval.',
  };
}

async function checkScanner(): Promise<DiagnosticCheck> {
  try {
    const state = await getScannerSyncState();
    if (!state?.last_success_at) {
      return {
        id: 'scanner',
        label: 'Scanner sync',
        status: 'warning',
        detail: 'The scanner has no recorded successful universe sync.',
        recommendation: 'A scanner refresh requires separate approval.',
      };
    }
    if (state.exchange_status === 'ERROR') {
      if (process.env.DISABLE_BACKGROUND_SCANNER === 'true') {
        return {
          id: 'scanner',
          label: 'Scanner sync',
          status: 'warning',
          detail: 'Background scanner sync is disabled in Cloudflare Staging (last legacy sync failed). Manual scans run on demand.',
          recommendation: 'Use the Scanner page for on-demand manual scans while background scheduling remains disabled.',
        };
      }
      return {
        id: 'scanner',
        label: 'Scanner sync',
        status: 'error',
        detail: 'The most recent scanner sync failed.',
        recommendation: 'Review the scanner sync evidence before approving another refresh.',
      };
    }
    return {
      id: 'scanner',
      label: 'Scanner sync',
      status: scannerSyncIsRecent(state.last_success_at) ? 'ok' : 'warning',
      detail: `Last successful sync: ${new Date(state.last_success_at).toLocaleString('en-US', { timeZone: 'UTC' })} UTC.`,
      recommendation: 'Pair discovery status does not establish fresh scan results. Review snapshot timestamps; no automatic recovery is performed.',
    };
  } catch {
    return {
      id: 'scanner',
      label: 'Scanner sync',
      status: 'error',
      detail: 'Scanner sync status could not be read.',
      recommendation: 'Check database connectivity and scanner migration availability.',
    };
  }
}

async function checkAiSupervisor(): Promise<DiagnosticCheck> {
  try {
    const res = await query<{ value_json: Record<string, unknown> | null }>(
      `SELECT value_json FROM public.app_settings WHERE key = 'ai_supervisor_heartbeat'`,
    );
    const hb = res.rows[0]?.value_json;
    if (!hb || typeof hb !== 'object') {
      return {
        id: 'ai-supervisor',
        label: 'AI supervisor heartbeat',
        status: 'warning',
        detail: 'No supervisor heartbeat recorded yet.',
        recommendation: 'Verify the AI agent worker is running and external calls are enabled.',
      };
    }
    const tickMs = Date.parse(String(hb.lastTickAt ?? ''));
    const ageSeconds = Number.isFinite(tickMs) ? Math.floor((Date.now() - tickMs) / 1000) : Number.POSITIVE_INFINITY;
    const mode = String(hb.mode ?? 'UNKNOWN');
    const workerDisabled = process.env.DISABLE_AI_AGENT_WORKER === 'true' || process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true';
    const status: DiagnosticStatus =
      mode === 'AI_CONNECTED' && ageSeconds <= 600 ? 'ok'
      : workerDisabled || ageSeconds <= 1800 ? 'warning'
      : 'error';
    return {
      id: 'ai-supervisor',
      label: 'AI supervisor heartbeat',
      status,
      detail: workerDisabled
        ? `DORMANT (DISABLED BY STAGING POLICY): Last legacy tick ${Number.isFinite(ageSeconds) ? `${ageSeconds}s ago` : 'unknown'} (${mode}), ${hb.executedCount ?? 0} executed.`
        : `Mode ${mode}, last tick ${Number.isFinite(ageSeconds) ? `${ageSeconds}s ago` : 'unknown'}, ${hb.executedCount ?? 0} executed / ${hb.successCount ?? 0} succeeded, ${hb.providerCount ?? 0} provider(s) on ${hb.hostId ?? 'unknown host'}.`,
      ...(status !== 'ok' && {
        recommendation: workerDisabled
          ? 'Background AI supervisor worker and paid external AI calls are intentionally disabled in Cloudflare Staging.'
          : 'Check workers/ai-agent-worker.ts scheduling, provider eligibility, and quota state.',
      }),
    };
  } catch {
    return {
      id: 'ai-supervisor',
      label: 'AI supervisor heartbeat',
      status: 'warning',
      detail: 'Supervisor heartbeat could not be read.',
    };
  }
}

async function checkAiTaskQueue(): Promise<DiagnosticCheck> {
  try {
    const metrics = await getTaskQueueMetrics(query);
    const oldestMs = metrics.oldestPendingAt ? Date.parse(metrics.oldestPendingAt) : NaN;
    const oldestAgeMinutes = Number.isFinite(oldestMs)
      ? Math.floor((Date.now() - oldestMs) / 60000)
      : null;
    const status: DiagnosticStatus = metrics.backlog > 400 ? 'error' : metrics.backlog > 100 || (oldestAgeMinutes ?? 0) > 360 ? 'warning' : 'ok';
    return {
      id: 'ai-task-queue',
      label: 'AI advisory task queue',
      status,
      detail: `Backlog ${metrics.backlog} (pending ${metrics.byStatus.pending}, running ${metrics.byStatus.running}, deferred ${metrics.byStatus.deferred}, failed ${metrics.byStatus.failed}); oldest pending ${oldestAgeMinutes === null ? 'none' : `${oldestAgeMinutes}m ago`}; next retry ${metrics.nextRetryAt ?? 'none'}.`,
      ...(status !== 'ok' && {
        recommendation: 'Review failed/deferred tasks and provider quota state; stale pending slots are expired automatically on agent runs.',
      }),
    };
  } catch {
    return {
      id: 'ai-task-queue',
      label: 'AI advisory task queue',
      status: 'warning',
      detail: 'Task queue metrics could not be read (migration may be pending).',
    };
  }
}

async function checkWorker(): Promise<DiagnosticCheck> {
  try {
    const health = await getWorkerHealthStatus();
    const disabledByPolicy = process.env.DISABLE_EMBEDDED_WORKER === 'true' && process.env.DEMO_ORDER_DISPATCH_ENABLED !== 'true';
    const status: DiagnosticStatus =
      health.status === 'ONLINE' ? 'ok'
      : health.status === 'DEGRADED' ? 'warning'
      : health.status === 'DORMANT' ? 'warning'
      : disabledByPolicy ? 'warning'
      : 'error';
    return {
      id: 'worker',
      label: 'Demo trading worker',
      status,
      detail: disabledByPolicy && health.status !== 'ONLINE'
        ? `DORMANT (DISABLED BY STAGING POLICY): ${health.message}`
        : `${health.status} (${health.source}): ${health.message}`,
      ...(status !== 'ok' && {
        recommendation: disabledByPolicy
          ? 'Demo order dispatch and background trading workers are intentionally disabled in Cloudflare Staging.'
          : 'Confirm scripts/demo-trading-worker.mjs is running where Demo automation is expected.',
      }),
    };
  } catch {
    return {
      id: 'worker',
      label: 'Demo trading worker',
      status: 'warning',
      detail: 'Worker health could not be determined.',
    };
  }
}

async function checkProtection(): Promise<DiagnosticCheck> {
  try {
    const res = await query<{ failed: number; protected_open: number }>(
      `SELECT COUNT(*) FILTER (WHERE protection_status = 'FAILED' AND closed_at IS NULL)::int AS failed,
              COUNT(*) FILTER (WHERE protection_status = 'PROTECTED' AND closed_at IS NULL)::int AS protected_open
         FROM public.trade_executions`,
    );
    const row = res.rows[0];
    const failed = row?.failed ?? 0;
    return {
      id: 'protection',
      label: 'Exchange protection monitoring',
      status: failed > 0 ? 'error' : 'ok',
      detail: `Execution records without a close timestamp: ${failed} marked FAILED protection and ${row?.protected_open ?? 0} marked PROTECTED.${failed > 0 ? ' Automatic Demo new entries are blocked until unresolved protection failures are remediated.' : ''} Current exchange positions and protection require signed evidence.`,
      ...(failed > 0 && {
        recommendation: 'Review PROTECTION_FAILED executions in Admin Trade Performance; remediation requires owner-approved order actions.',
      }),
    };
  } catch {
    return {
      id: 'protection',
      label: 'Exchange protection monitoring',
      status: 'warning',
      detail: 'Protection status could not be read.',
    };
  }
}

async function checkReconciliation(): Promise<DiagnosticCheck> {
  try {
    const res = await query<{ pending_closed: number; pending_failed: number; pending_protection_failed: number; pending_other: number }>(
      `SELECT COUNT(*) FILTER (WHERE execution_status = 'CLOSED')::int AS pending_closed,
              COUNT(*) FILTER (WHERE execution_status = 'FAILED')::int AS pending_failed,
              COUNT(*) FILTER (WHERE execution_status = 'PROTECTION_FAILED')::int AS pending_protection_failed,
              COUNT(*) FILTER (WHERE (execution_status IN ('CLOSED', 'FAILED', 'PROTECTION_FAILED')) IS NOT TRUE)::int AS pending_other
         FROM public.trade_executions
        WHERE reconciliation_status = 'PENDING'`,
    );
    const row = res.rows[0];
    const pendingClosed = row?.pending_closed ?? 0;
    const pendingFailed = row?.pending_failed ?? 0;
    const pendingProtectionFailed = row?.pending_protection_failed ?? 0;
    const pendingOther = row?.pending_other ?? 0;
    const totalPending = pendingClosed + pendingFailed + pendingProtectionFailed + pendingOther;
    return {
      id: 'reconciliation',
      label: 'Financial reconciliation backlog',
      status: totalPending > 0 ? 'warning' : 'ok',
      detail: `Pending reconciliation by execution status: ${pendingClosed} CLOSED, ${pendingFailed} FAILED, ${pendingProtectionFailed} PROTECTION_FAILED, ${pendingOther} other. Exchange exposure requires signed evidence.`,
      ...(totalPending > 0 && {
        recommendation: 'Run the bounded signed-read reconciliation preview; financial corrections need separate owner approval.',
      }),
    };
  } catch {
    return {
      id: 'reconciliation',
      label: 'Financial reconciliation backlog',
      status: 'warning',
      detail: 'Reconciliation status could not be read.',
    };
  }
}

function checkDeployment(): DiagnosticCheck {
  const commit =
    process.env.SMARTEXIT_GIT_COMMIT?.trim() ||
    (typeof cloudflareCommit === 'string' ? cloudflareCommit.trim() : '') ||
    process.env.RENDER_GIT_COMMIT?.trim() ||
    process.env.VERCEL_GIT_COMMIT_SHA?.trim() ||
    '';
  const hostLabel =
    process.env.SMARTEXIT_DEPLOYMENT_ENV === 'staging'
      ? 'Cloudflare Workers (staging)'
      : process.env.RENDER_SERVICE_NAME ?? process.env.VERCEL_ENV ?? 'this host';
  return {
    id: 'deployment',
    label: 'Deployment version',
    status: commit ? 'ok' : 'warning',
    detail: commit
      ? `Running commit ${commit.slice(0, 12)} on ${hostLabel}.`
      : 'No deployment commit identifier is exposed to the runtime.',
    ...(!commit && {
      recommendation: 'Verify the deployed commit matches the intended functional-staging SHA.',
    }),
  };
}

async function checkPushDelivery(): Promise<DiagnosticCheck> {
  try {
    const res = await query<{ failed_24h: number; subscriptions: number }>(
      `SELECT (SELECT COUNT(*)::int FROM public.push_delivery_attempts
                WHERE updated_at > NOW() - INTERVAL '24 hours' AND status <> 'DELIVERED') AS failed_24h,
              (SELECT COUNT(*)::int FROM public.push_subscriptions) AS subscriptions`,
    ).catch(() => ({ rows: [] as Array<{ failed_24h: number; subscriptions: number }> }));
    if (!res.rows[0]) {
      return { id: 'push', label: 'Push notification delivery', status: 'warning', detail: 'Push delivery tables unavailable.' };
    }
    const row = res.rows[0];
    const failed = row.failed_24h ?? 0;
    return {
      id: 'push',
      label: 'Push notification delivery',
      status: failed > 10 ? 'warning' : 'ok',
      detail: `${failed} non-delivered push attempt(s) in 24h across ${row.subscriptions ?? 0} subscription(s).`,
      ...(failed > 10 && {
        recommendation: 'Review push_delivery_attempts errors and provider credentials.',
      }),
    };
  } catch {
    return {
      id: 'push',
      label: 'Push notification delivery',
      status: 'warning',
      detail: 'Push delivery status could not be read.',
    };
  }
}

export async function GET() {
  try {
    const admin = await requireAdmin();
    if (!allowRead(admin.id)) {
      return NextResponse.json({ error: 'Too many diagnostics requests. Wait a minute and retry.' }, {
        status: 429, headers: { 'Cache-Control': 'no-store' },
      });
    }
    const checks = await Promise.all([
      checkDatabase(),
      checkAuthSecret(),
      checkEmail(),
      marketConnectivityStatus(),
      checkScanner(),
      checkAiSupervisor(),
      checkAiTaskQueue(),
      checkWorker(),
      checkProtection(),
      checkReconciliation(),
      checkDeployment(),
      checkPushDelivery(),
    ]);
    return NextResponse.json({ data: { checks, checkedAt: new Date().toISOString() } }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const message = error instanceof AuthError ? error.message : 'Diagnostics could not be completed.';
    const status = error instanceof AuthError ? error.status : 503;
    return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
  }
}
