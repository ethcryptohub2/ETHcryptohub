import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import {
  accountScopeKey,
  buildReconciliationPreview,
  matchExecutionsWithExchangeEvidence,
  type AuditBucket,
  type OpenPositionSummary,
  type ReconciliationPreview,
  type ReconciliationPreviewRecord,
  type SymbolExchangeEvidence,
  type TradeExecutionAuditInput,
} from '../../../../../lib/reconciliation-preview';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type StoredLatestAuditPreview = {
  jobId?: string;
  approvalSha?: string;
  status?: string;
  adminUserId?: number;
  updatedAt?: string;
  preview?: ReconciliationPreview;
};

type ExecutionQueryRow = {
  id: string;
  user_id: number | string;
  symbol: string;
  side: string;
  execution_status: string;
  reconciliation_status: string | null;
  binance_order_id: string | null;
  client_order_id: string | null;
  sl_order_id: string | null;
  tp_order_id: string | null;
  trailing_order_id: string | null;
  exit_order_id: string | null;
  sl_client_algo_id: string | null;
  tp_client_algo_id: string | null;
  trailing_client_algo_id: string | null;
  progressive_sl_order_id: string | null;
  progressive_sl_client_algo_id: string | null;
  exit_client_order_id: string | null;
  quantity: string | null;
  actual_fill_price: string | null;
  entry_price: string | null;
  exit_fill_price: string | null;
  created_at: string | null;
  closed_at: string | null;
};

function parseBucketParam(raw: string | null): AuditBucket | 'ALL' {
  if (raw === 'CLOSED_PENDING' || raw === 'FAILED_PENDING' || raw === 'PROTECTION_FAILED_PENDING') {
    return raw;
  }
  return 'ALL';
}

function toAuditInput(r: ExecutionQueryRow, environment: 'DEMO' | 'LIVE'): TradeExecutionAuditInput {
  return {
    id: r.id,
    userId: r.user_id,
    provider: 'BINANCE',
    environment,
    symbol: r.symbol,
    side: r.side,
    executionStatus: r.execution_status,
    reconciliationStatus: r.reconciliation_status,
    quantity: r.quantity,
    entryPrice: r.entry_price,
    actualFillPrice: r.actual_fill_price,
    exitFillPrice: r.exit_fill_price,
    binanceOrderId: r.binance_order_id,
    clientOrderId: r.client_order_id,
    slOrderId: r.sl_order_id,
    tpOrderId: r.tp_order_id,
    trailingOrderId: r.trailing_order_id,
    exitOrderId: r.exit_order_id,
    slClientAlgoId: r.sl_client_algo_id,
    tpClientAlgoId: r.tp_client_algo_id,
    trailingClientAlgoId: r.trailing_client_algo_id,
    progressiveSlOrderId: r.progressive_sl_order_id,
    progressiveSlClientAlgoId: r.progressive_sl_client_algo_id,
    exitClientOrderId: r.exit_client_order_id,
    createdAt: r.created_at,
    closedAt: r.closed_at,
  };
}

// READ-ONLY reconciliation preview. PERFORMS NO WRITES. Actual financial
// corrections require separate owner approval + the locked reconcile path.
// Audits CLOSED/PENDING, FAILED/PENDING, and PROTECTION_FAILED/PENDING separately
// while keeping open positions separate. Exact account-specific evidence is
// scoped per record (userId + provider + environment). Customer evidence is
// never inferred from the Admin Demo account.
export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const environment: 'DEMO' | 'LIVE' =
      request.nextUrl.searchParams.get('environment') === 'LIVE' ? 'LIVE' : 'DEMO';
    const limitParam = Number(request.nextUrl.searchParams.get('limit') ?? '200');
    const limit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(Math.floor(limitParam), 5000))
      : 200;
    const bucketFilter = parseBucketParam(request.nextUrl.searchParams.get('bucket'));

    // 1. Refresh pending and open-position counts dynamically from DB before processing.
    const countsRes = await query<{
      closed_pending: string;
      failed_pending: string;
      protection_failed_pending: string;
      open_positions: string;
      reconciled: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE execution_status = 'CLOSED' AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')::TEXT AS closed_pending,
         COUNT(*) FILTER (WHERE execution_status = 'FAILED' AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')::TEXT AS failed_pending,
         COUNT(*) FILTER (WHERE execution_status = 'PROTECTION_FAILED' AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')::TEXT AS protection_failed_pending,
         COUNT(*) FILTER (WHERE execution_status IN ('ENTRY_FILLED', 'PROTECTED'))::TEXT AS open_positions,
         COUNT(*) FILTER (WHERE COALESCE(reconciliation_status, 'PENDING') = 'RECONCILED')::TEXT AS reconciled
       FROM public.trade_executions
       WHERE exchange = 'BINANCE' AND environment = $1`,
      [environment],
    ).catch(() => ({
      rows: [
        {
          closed_pending: '0',
          failed_pending: '0',
          protection_failed_pending: '0',
          open_positions: '0',
          reconciled: '0',
        },
      ],
    }));

    const dbRow = countsRes.rows[0];
    const dbCounts = {
      closedPending: Number(dbRow?.closed_pending ?? 0),
      failedPending: Number(dbRow?.failed_pending ?? 0),
      protectionFailedPending: Number(dbRow?.protection_failed_pending ?? 0),
      openPositions: Number(dbRow?.open_positions ?? 0),
      reconciled: Number(dbRow?.reconciled ?? 0),
      refreshedAt: new Date().toISOString(),
    };

    const targetStatuses =
      bucketFilter === 'CLOSED_PENDING'
        ? ['CLOSED']
        : bucketFilter === 'FAILED_PENDING'
          ? ['FAILED']
          : bucketFilter === 'PROTECTION_FAILED_PENDING'
            ? ['PROTECTION_FAILED']
            : ['CLOSED', 'FAILED', 'PROTECTION_FAILED'];

    // 2. Load pending rows across requested buckets (read-only).
    const pendingRes = await query<ExecutionQueryRow>(
      `SELECT id::TEXT, user_id, symbol, side, execution_status, reconciliation_status,
              binance_order_id, client_order_id, sl_order_id, tp_order_id, trailing_order_id,
              exit_order_id, sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id,
              progressive_sl_order_id, progressive_sl_client_algo_id, exit_client_order_id,
              quantity::TEXT, actual_fill_price::TEXT, entry_price::TEXT, exit_fill_price::TEXT,
              created_at::TEXT, closed_at::TEXT
         FROM public.trade_executions
        WHERE exchange = 'BINANCE' AND environment = $1
          AND execution_status = ANY($2::TEXT[])
          AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED'
        ORDER BY id DESC
        LIMIT $3`,
      [environment, targetStatuses, limit],
    ).catch(() => ({ rows: [] as ExecutionQueryRow[] }));

    // 3. Load open positions separately (ENTRY_FILLED, PROTECTED) so they are never mixed into closed-pending counts.
    const openRes = await query<{
      id: string;
      user_id: number | string;
      symbol: string;
      execution_status: string;
      quantity: string | null;
      actual_fill_price: string | null;
      entry_price: string | null;
    }>(
      `SELECT id::TEXT, user_id, symbol, execution_status,
              quantity::TEXT, actual_fill_price::TEXT, entry_price::TEXT
         FROM public.trade_executions
        WHERE exchange = 'BINANCE' AND environment = $1
          AND execution_status IN ('ENTRY_FILLED', 'PROTECTED')
        ORDER BY id DESC
        LIMIT 200`,
      [environment],
    ).catch(() => ({ rows: [] }));

    // 4. Load any read-only signed-read audit preview cached in app_settings.
    const storedAuditRes = await query<{ value_json: StoredLatestAuditPreview }>(
      `SELECT value_json
         FROM public.app_settings
        WHERE key = $1
        LIMIT 1`,
      [`smartexit_demo_audit_latest_preview:BINANCE:${environment}`],
    ).catch(() => ({ rows: [] as Array<{ value_json: StoredLatestAuditPreview }> }));

    const storedAudit = storedAuditRes.rows[0]?.value_json ?? null;
    const auditedRecordIndex = new Map<string, ReconciliationPreviewRecord>();
    const auditedOpenPosIndex = new Map<string, OpenPositionSummary>();
    if (storedAudit?.preview?.records) {
      for (const rec of storedAudit.preview.records) {
        if (rec.evidence?.account) {
          auditedRecordIndex.set(`${rec.recordId}::${rec.evidence.account}`, rec);
        }
      }
    }
    if (storedAudit?.preview?.openPositions) {
      for (const op of storedAudit.preview.openPositions) {
        auditedOpenPosIndex.set(`${op.recordId}::${op.account}`, op);
      }
    }

    // 5. Load read-only cached exchange records from binance_demo_reconciliation_records (DEMO only)
    //    for any pending execution not already covered by a signed-read audit record.
    const evidenceByAccountSymbol = new Map<string, SymbolExchangeEvidence>();
    const pendingInputs = pendingRes.rows.map((r) => toAuditInput(r, environment));

    if (environment === 'DEMO' && pendingInputs.length > 0) {
      const userIds = Array.from(
        new Set(pendingInputs.map((e) => Number(e.userId)).filter((n) => Number.isSafeInteger(n) && n > 0)),
      );
      const symbols = Array.from(new Set(pendingInputs.map((e) => e.symbol)));
      if (userIds.length > 0 && symbols.length > 0) {
        const cachedRes = await query<{
          user_id: number | string;
          symbol: string;
          record_type: string;
          raw_payload: Record<string, unknown>;
        }>(
          `SELECT user_id, symbol, record_type, raw_payload
             FROM public.binance_demo_reconciliation_records
            WHERE user_id = ANY($1::INTEGER[])
              AND symbol = ANY($2::TEXT[])`,
          [userIds, symbols],
        ).catch(() => ({ rows: [] }));

        for (const row of cachedRes.rows) {
          const account = accountScopeKey(row.user_id, 'BINANCE', 'DEMO');
          const key = `${account}:${row.symbol}`;
          let ev = evidenceByAccountSymbol.get(key);
          if (!ev) {
            ev = {
              account,
              symbol: row.symbol,
              available: true,
              fills: [],
              income: [],
              orderHistory: [],
              openOrders: [],
              openAlgoOrders: [],
              allAlgoOrders: [],
              openAlgoSupported: false,
              allAlgoSupported: false,
              warnings: ['derived from cached binance_demo_reconciliation_records'],
            };
            evidenceByAccountSymbol.set(key, ev);
          }
          if (row.record_type === 'TRADE_FILL') {
            ev.fills.push(row.raw_payload);
          } else if (row.record_type.startsWith('INCOME_')) {
            ev.income.push(row.raw_payload);
          } else if (row.record_type === 'ORDER') {
            ev.orderHistory.push(row.raw_payload);
          }
        }
      }
    }

    // Match cached evidence for executions not already resolved by a signed-read audit.
    const uncachedOrCachedInputs: TradeExecutionAuditInput[] = [];
    const preResolvedRecords = new Map<string, ReconciliationPreviewRecord>();
    for (const item of pendingInputs) {
      const account = accountScopeKey(item.userId, 'BINANCE', environment);
      const audited = auditedRecordIndex.get(`${item.id}::${account}`);
      if (audited && audited.classification !== 'unavailable') {
        preResolvedRecords.set(item.id, audited);
      } else {
        uncachedOrCachedInputs.push(item);
      }
    }

    const matchedInputs = matchExecutionsWithExchangeEvidence({
      executions: uncachedOrCachedInputs,
      evidenceByAccountSymbol,
    });
    const matchedById = new Map(matchedInputs.map((m) => [m.recordId, m]));

    const num = (v: string | null) =>
      v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;

    const openPositions: OpenPositionSummary[] = openRes.rows.map((op) => {
      const account = accountScopeKey(op.user_id, 'BINANCE', environment);
      const audited = auditedOpenPosIndex.get(`${op.id}::${account}`);
      return {
        recordId: op.id,
        account,
        symbol: op.symbol,
        executionStatus: op.execution_status,
        quantity: num(op.quantity),
        entryPrice: num(op.actual_fill_price) ?? num(op.entry_price),
        confirmedOpenOnExchange: audited?.confirmedOpenOnExchange ?? null,
      };
    });

    const combinedClassificationInputs = pendingInputs.map((item) => {
      const pre = preResolvedRecords.get(item.id);
      if (pre) {
        return {
          recordId: pre.recordId,
          reconciliationStatus: item.reconciliationStatus ?? 'PENDING',
          executionStatus: item.executionStatus,
          auditBucket: pre.evidence.auditBucket ?? undefined,
          account: pre.evidence.account,
          symbol: pre.evidence.symbol,
          exchangeOrderId: pre.evidence.exchangeOrderId,
          clientOrderId: pre.evidence.clientOrderId,
          algoId: pre.evidence.algoId,
          clientAlgoId: pre.evidence.clientAlgoId,
          verifiedEntryQty: pre.evidence.verifiedEntryQty,
          verifiedExitQty: pre.evidence.verifiedExitQty,
          entryPrice: pre.evidence.entryPrice,
          exitPrice: pre.evidence.exitPrice,
          grossRealizedPnl: pre.evidence.grossRealizedPnl,
          commission: pre.evidence.commission,
          fundingFee: pre.evidence.fundingFee,
          netRealizedPnl: pre.evidence.netRealizedPnl,
          currency: pre.evidence.currency,
          exitReason: pre.evidence.exitReason,
          confirmedOpenOnExchange: pre.evidence.confirmedOpenOnExchange,
          partialFillCount: pre.evidence.partialFillCount,
          partialExitCount: pre.evidence.partialExitCount,
          sources: pre.evidence.sources,
          note: pre.classification === 'ambiguous' ? (pre.evidence.note ?? pre.reason) : pre.evidence.note,
          evidenceAvailable: true,
          exchangeVerified: pre.classification === 'verified',
          ambiguous: pre.classification === 'ambiguous',
          isClosed: item.executionStatus === 'CLOSED',
        };
      }
      return matchedById.get(item.id)!;
    });

    const preview = buildReconciliationPreview({
      records: combinedClassificationInputs,
      environment,
      bucketTotalsInDb: {
        CLOSED_PENDING: dbCounts.closedPending,
        FAILED_PENDING: dbCounts.failedPending,
        PROTECTION_FAILED_PENDING: dbCounts.protectionFailedPending,
      },
      openPositions,
    });

    return NextResponse.json(
      {
        ...preview,
        dbCounts,
        bucketFilter,
        auditCoverage: {
          hasSignedReadSnapshot: Boolean(storedAudit?.preview),
          lastAuditAt: storedAudit?.updatedAt ?? null,
          auditStatus: storedAudit?.status ?? null,
          auditJobId: storedAudit?.jobId ?? null,
        },
        source:
          'read-only reconciliation preview across CLOSED/PENDING, FAILED/PENDING, and PROTECTION_FAILED/PENDING; signed-read collection available via approved-read historical audit',
        noStore: true,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: error.message || 'Admin only' },
        { status: error.status || 403, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return NextResponse.json(
      { error: 'Reconciliation preview unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
