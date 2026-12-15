import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { createAdminReadLimiter } from '../../../../lib/admin-read-rate-limit';
import * as db from '../../../../lib/db';
import { commit as cloudflareCommit } from '../../../../cloudflare/revision.js';
import {
  buildSystemDiagnostics,
  filterDiagnosticEvents,
  sanitizeDiagnosticText,
  type DiagnosticEvent,
  type DiagnosticsSnapshot,
  type ProbeResult,
} from '../../../../lib/system-diagnostics';
import { readStoredDiagnosticEvents } from '../../../../lib/system-diagnostics-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const allowRead = createAdminReadLimiter(30);

type QueryFn = (sql: string, values?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

async function probe(run: QueryFn): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const result = await run('SELECT current_database() AS db, current_user AS role');
    const row = result.rows[0] ?? {};
    return {
      ok: true,
      durationMs: Date.now() - started,
      database: typeof row.db === 'string' ? row.db : null,
      role: typeof row.role === 'string' ? row.role : null,
      error: null,
    };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const message = error instanceof Error ? error.message : 'Database probe failed.';
    return {
      ok: false,
      durationMs: Date.now() - started,
      database: null,
      role: null,
      error: { code, message: sanitizeDiagnosticText(message) },
    };
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function numberValue(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

async function collect(reader: QueryFn, writer: QueryFn): Promise<DiagnosticsSnapshot> {
  const checkedAt = new Date().toISOString();
  const [readerProbe, writerProbe] = await Promise.all([probe(reader), probe(writer)]);
  const privileges = writerProbe.ok ? await writer(
    `SELECT has_function_privilege(current_user, 'public.normalize_signal_symbol(text)', 'EXECUTE') AS normalize_signal_symbol,
            has_table_privilege(current_user, 'public.market_signals', 'INSERT') AS insert_market_signals`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })) : { rows: [] };
  const privilegeRow = privileges.rows[0] ?? {};
  const sync = await reader(
    `SELECT exchange_status, discovered_count, inactive_count, last_attempt_at, last_success_at, last_error
       FROM public.scanner_sync_state WHERE singleton = TRUE`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const syncRow = sync.rows[0] ?? {};
  const settings = await writer(
    `SELECT key, value_json FROM public.app_settings
      WHERE key IN ('scanner_v2_state', 'scanner_symbol_diagnostics')`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const byKey = new Map(settings.rows.map((row) => [String(row.key), row.value_json]));
  const cycle = (byKey.get('scanner_v2_state') ?? {}) as Record<string, unknown>;
  const diagnostics = (byKey.get('scanner_symbol_diagnostics') ?? {}) as { latestCycle?: Array<Record<string, unknown>> };
  const counts = await writer(
    `SELECT count(*)::int AS configured,
            count(*) FILTER (WHERE is_enabled)::int AS writer_enabled
       FROM public.scanner_coin_configs`,
  ).catch(() => ({ rows: [{}] as Array<Record<string, unknown>> }));
  const readerCounts = await reader(
    `SELECT count(*)::int AS reader_visible
       FROM public.scanner_coin_configs`,
  ).catch(() => ({ rows: [{}] as Array<Record<string, unknown>> }));
  const failures = await writer(
    `SELECT occurred_at, error_message
       FROM public.signal_persistence_failures
      ORDER BY occurred_at DESC
      LIMIT 20`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const latestSignal = await writer(
    `SELECT max(generated_at) AS latest_signal FROM public.market_signals`,
  ).catch(() => ({ rows: [{}] as Array<Record<string, unknown>> }));
  const squareSettings = await writer(
    `SELECT publishing_mode, emergency_stop FROM public.square_settings WHERE id = 1`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const squareCounts = await writer(
    `SELECT status, count(*)::int AS n FROM public.square_post_queue GROUP BY status`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const squareMeta = await writer(
    `SELECT max(approved_at) AS last_approved_at,
            (SELECT left(error_reason, 180) FROM public.square_post_queue
              WHERE error_reason IS NOT NULL ORDER BY updated_at DESC LIMIT 1) AS last_error
       FROM public.square_post_queue`,
  ).catch(() => ({ rows: [{}] as Array<Record<string, unknown>> }));
  const stored = await readStoredDiagnosticEvents();
  const syncError = text(syncRow.last_error);
  const derived: DiagnosticEvent[] = [];
  if (syncError) {
    derived.push({
      event_id: `sync-${text(syncRow.last_attempt_at) ?? checkedAt}`,
      correlation_id: 'scanner-sync',
      timestamp: text(syncRow.last_attempt_at) ?? checkedAt,
      environment: process.env.SMARTEXIT_DEPLOYMENT_ENV ?? 'unknown',
      service: 'binance',
      component: 'exchange-info',
      operation: 'GET /fapi/v1/exchangeInfo',
      severity: 'error',
      status: 'failed',
      request_host: 'fapi.binance.com',
      request_path: '/fapi/v1/exchangeInfo',
      http_status: Number(/HTTP (\d+)/.exec(syncError)?.[1] ?? 0) || null,
      error_code: 'exchange_info',
      sanitized_error_message: sanitizeDiagnosticText(syncError, 180),
      response_classification: syncError.toLowerCase().includes('html') || syncError.toLowerCase().includes('server=cloudflare')
        ? 'cloudflare_edge_block_html'
        : 'access_restricted',
      retryable: false,
      attempt_number: 1,
      duration_ms: null,
      remediation_hint: 'Preserve the last-known-good universe. Do not treat an HTML 403 as a JSON rate limit.',
    });
  }
  for (const failure of failures.rows) {
    const message = text(failure.error_message) ?? '';
    derived.push({
      event_id: `persist-${text(failure.occurred_at) ?? checkedAt}`,
      correlation_id: 'signal-persistence',
      timestamp: text(failure.occurred_at) ?? checkedAt,
      environment: process.env.SMARTEXIT_DEPLOYMENT_ENV ?? 'unknown',
      service: 'signals',
      component: 'persistence',
      operation: 'INSERT market_signals',
      severity: 'error',
      status: 'failed',
      request_host: '',
      request_path: '',
      http_status: null,
      error_code: /permission denied/i.test(message) ? '42501' : 'write_failed',
      sanitized_error_message: sanitizeDiagnosticText(message, 180),
      response_classification: /permission denied/i.test(message) ? 'schema_privilege' : 'write_failed',
      retryable: false,
      attempt_number: 1,
      duration_ms: null,
      remediation_hint: /normalize_signal_symbol/i.test(message)
        ? 'EXECUTE on normalize_signal_symbol is denied for the customer writer. Approval is required before any grant.'
        : 'Inspect the persistence rejection. Do not insert a fabricated signal.',
    });
  }
  const squareRow = squareSettings.rows[0] ?? {};
  const squareMetaRow = squareMeta.rows[0] ?? {};
  const symbolFailures = Array.isArray(diagnostics.latestCycle) ? diagnostics.latestCycle : [];
  return {
    checkedAt,
    environment: process.env.SMARTEXIT_DEPLOYMENT_ENV ?? 'unknown',
    commit: cloudflareCommit,
    workerVersion: null,
    tradingEnabled: process.env.BINANCE_FUTURES_TRADING_ENABLED === 'true',
    demoDispatchEnabled: process.env.DEMO_ORDER_DISPATCH_ENABLED === 'true',
    liveDispatchEnabled: process.env.BINANCE_FUTURES_LIVE_TRADING_ENABLED === 'true',
    paidAiEnabled: process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
    reader: readerProbe,
    writer: writerProbe,
    writerPrivileges: {
      normalizeSignalSymbol: typeof privilegeRow.normalize_signal_symbol === 'boolean' ? privilegeRow.normalize_signal_symbol : null,
      insertMarketSignals: typeof privilegeRow.insert_market_signals === 'boolean' ? privilegeRow.insert_market_signals : null,
    },
    sync: sync.rows.length ? {
      status: text(syncRow.exchange_status),
      lastAttemptAt: text(syncRow.last_attempt_at),
      lastSuccessAt: text(syncRow.last_success_at),
      discovered: numberValue(syncRow.discovered_count),
      inactive: numberValue(syncRow.inactive_count),
      error: syncError,
    } : null,
    cycle: cycle.cycleId || cycle.state ? {
      cycleId: text(cycle.cycleId),
      state: text(cycle.state),
      startedAt: text(cycle.startedAt),
      completedAt: text(cycle.completedAt),
      durationMs: numberValue(cycle.durationMs),
      cursor: numberValue(cycle.cycleCursor),
      total: numberValue(cycle.totalEligible),
      successful: numberValue(cycle.successfulCount),
      failed: numberValue(cycle.failedCount),
      skipped: numberValue(cycle.skippedCount),
      coverage: numberValue(cycle.coveragePercent),
      newSignals: numberValue(cycle.newSignals),
    } : null,
    counts: {
      configured: numberValue(counts.rows[0]?.configured),
      writerEnabled: numberValue(counts.rows[0]?.writer_enabled),
      readerVisible: numberValue(readerCounts.rows[0]?.reader_visible),
      scanUniverse: numberValue(cycle.totalEligible),
    },
    symbolFailures: symbolFailures.slice(0, 12).map((failure) => ({
      symbol: text(failure.symbol) ?? 'unknown',
      provider: text(failure.provider) ?? 'UNSPECIFIED',
      outcome: text(failure.finalOutcome) ?? 'unknown',
      message: sanitizeDiagnosticText(failure.errorMessage ?? '', 120),
    })),
    persistenceFailures: failures.rows.map((failure) => ({
      occurredAt: text(failure.occurred_at) ?? checkedAt,
      message: text(failure.error_message) ?? '',
    })),
    latestSignalAt: text(latestSignal.rows[0]?.latest_signal),
    square: squareSettings.rows.length || squareCounts.rows.length ? {
      mode: text(squareRow.publishing_mode),
      emergencyStop: typeof squareRow.emergency_stop === 'boolean' ? squareRow.emergency_stop : null,
      counts: Object.fromEntries(squareCounts.rows.map((row) => [text(row.status) ?? 'UNKNOWN', numberValue(row.n) ?? 0])),
      lastApprovedAt: text(squareMetaRow.last_approved_at),
      lastError: text(squareMetaRow.last_error),
    } : null,
    events: [...derived, ...stored].slice(0, 200),
  };
}

export async function GET(request: Request) {
  try {
    const admin = await requireAdmin();
    if (!allowRead(admin.id)) {
      return NextResponse.json({ error: 'Too many diagnostics requests. Wait a minute and retry.' }, {
        status: 429,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const url = new URL(request.url);
    const snapshot = await collect(db.query, db.authQuery);
    const report = buildSystemDiagnostics(snapshot);
    const since = url.searchParams.get('range') === '24h'
      ? new Date(Date.now() - 24 * 60 * 60_000).toISOString()
      : null;
    const events = filterDiagnosticEvents(report.events, {
      service: url.searchParams.get('service') ?? '',
      severity: url.searchParams.get('severity') ?? '',
      status: url.searchParams.get('status') ?? '',
      query: url.searchParams.get('q') ?? '',
      since,
    });
    return NextResponse.json({
      data: { ...report, events, checkedAt: snapshot.checkedAt },
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503;
    const message = error instanceof AuthError ? error.message : 'System diagnostics could not be completed.';
    return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
  }
}
