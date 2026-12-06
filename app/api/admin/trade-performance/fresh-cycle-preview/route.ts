import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type CountRow = {
  count: string;
};

function countValue(value: string | undefined) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('Fresh cycle preview returned an invalid database count.');
  }
  return parsed;
}

export async function GET() {
  try {
    await requireAdmin();

    const [signalsResult, executionsResult, evidenceResult, readinessResult, queueTablesResult] =
      await Promise.all([
        query<CountRow>(
          `SELECT COUNT(*)::TEXT AS count
             FROM public.market_signals`,
        ),
        query<{
          execution_status: string;
          count: string;
        }>(
          `SELECT execution_status, COUNT(*)::TEXT AS count
             FROM public.trade_executions
            WHERE exchange = 'BINANCE' AND environment = 'DEMO'
            GROUP BY execution_status
            ORDER BY execution_status`,
        ),
        query<{
          total_records: string;
          matched_trade_fills: string;
        }>(
          `SELECT COUNT(*)::TEXT AS total_records,
                  COUNT(*) FILTER (
                    WHERE record_type = 'TRADE_FILL' AND matched_execution_id IS NOT NULL
                  )::TEXT AS matched_trade_fills
             FROM public.binance_demo_reconciliation_records`,
        ),
        query<{
          open_positions: string;
          protection_failed: string;
          closed_pending_reconciliation: string;
          verified_closed_trades: string;
          verified_net_pnl: string;
        }>(
          `SELECT
             COUNT(*) FILTER (
               WHERE execution_status IN ('ENTRY_FILLED', 'PROTECTED')
             )::TEXT AS open_positions,
             COUNT(*) FILTER (
               WHERE execution_status = 'PROTECTION_FAILED'
             )::TEXT AS protection_failed,
             COUNT(*) FILTER (
               WHERE execution_status = 'CLOSED'
                 AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED'
             )::TEXT AS closed_pending_reconciliation,
             COUNT(*) FILTER (
               WHERE execution_status = 'CLOSED'
                 AND reconciliation_status = 'RECONCILED'
                 AND net_realized_pnl IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                     FROM public.binance_demo_reconciliation_records evidence
                    WHERE evidence.matched_execution_id = trade_executions.id
                      AND evidence.record_type = 'TRADE_FILL'
                 )
             )::TEXT AS verified_closed_trades,
             COALESCE(SUM(net_realized_pnl) FILTER (
               WHERE execution_status = 'CLOSED'
                 AND reconciliation_status = 'RECONCILED'
                 AND net_realized_pnl IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                     FROM public.binance_demo_reconciliation_records evidence
                    WHERE evidence.matched_execution_id = trade_executions.id
                      AND evidence.record_type = 'TRADE_FILL'
                 )
             ), 0)::TEXT AS verified_net_pnl
           FROM public.trade_executions
          WHERE exchange = 'BINANCE' AND environment = 'DEMO'`,
        ),
        query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_type = 'BASE TABLE'
              AND (table_name ILIKE '%job%' OR table_name ILIKE '%queue%')
            ORDER BY table_name`,
        ),
      ]);

    const readiness = readinessResult.rows[0];
    if (!readiness || !signalsResult.rows[0] || !evidenceResult.rows[0]) {
      throw new Error('Fresh cycle preview is missing required database evidence.');
    }
    const verifiedNetPnl = Number(readiness.verified_net_pnl);
    if (!Number.isFinite(verifiedNetPnl)) {
      throw new Error('Fresh cycle preview returned invalid verified P&L.');
    }

    const executionCounts = executionsResult.rows.map((row) => ({
      status: row.execution_status,
      count: countValue(row.count),
    }));

    return NextResponse.json(
      {
        data: {
          previewOnly: true,
          activationAvailable: false,
          generatedAt: new Date().toISOString(),
          proposedReportingBaseline: { closedTrades: 0, netRealizedPnl: 0 },
          preservedHistory: {
            signals: countValue(signalsResult.rows[0].count),
            demoExecutions: executionCounts.reduce((sum, item) => sum + item.count, 0),
            demoEvidenceRecords: countValue(evidenceResult.rows[0].total_records),
            matchedTradeFills: countValue(evidenceResult.rows[0].matched_trade_fills),
            verifiedClosedTrades: countValue(readiness.verified_closed_trades),
            verifiedNetPnl,
          },
          demoReadiness: {
            openPositions: countValue(readiness.open_positions),
            protectionFailed: countValue(readiness.protection_failed),
            closedPendingReconciliation: countValue(readiness.closed_pending_reconciliation),
          },
          executionsByStatus: executionCounts,
          detectedQueueTables: queueTablesResult.rows.map((row) => row.table_name),
          changesMade: {
            recordsArchived: 0,
            jobsCancelled: 0,
            cycleActivated: false,
          },
        },
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error fetching fresh cycle preview:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Fresh cycle preview unavailable.' },
      { status: 503 },
    );
  }
}
