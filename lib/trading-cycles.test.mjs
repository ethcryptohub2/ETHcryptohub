import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  activateFreshTradingCycle,
  computeCycleWinRate,
  getFreshCyclePreview,
  getTradingCyclesReport,
  TRADING_CYCLE_CONFIRMATION_PHRASE,
  TradingCycleError,
} from './trading-cycles.ts';

function schemaRow(overrides = {}) {
  return {
    trading_cycles_tbl: 'public.trading_cycles',
    ai_tasks_tbl: 'public.ai_advisory_tasks',
    square_queue_tbl: 'public.square_post_queue',
    high_risk_tbl: 'public.high_risk_scalping_signals',
    recon_tbl: 'public.binance_demo_reconciliation_records',
    ms_cycle: true,
    ms_archived: true,
    te_cycle: true,
    te_archived: true,
    sqd_cycle: true,
    sqd_archived: true,
    ...overrides,
  };
}

function createPreviewMockQuery(overrides = {}) {
  const queries = [];
  const schema = schemaRow(overrides.schema);

  const queryFn = async (sql, values = []) => {
    queries.push({ sql, values });

    if (/to_regclass\('public\.trading_cycles'\)/i.test(sql)) {
      return { rows: [schema], rowCount: 1 };
    }
    if (/FROM public\.trading_cycles[\s\S]*status = 'ACTIVE'/i.test(sql)) {
      return { rows: overrides.activeCycleRows ?? [], rowCount: (overrides.activeCycleRows ?? []).length };
    }
    if (/COALESCE\(MAX\(cycle_number\), 0\)/i.test(sql)) {
      return { rows: [{ max_num: overrides.maxCycleNumber ?? 0 }], rowCount: 1 };
    }
    if (/FROM public\.market_signals/i.test(sql) && /archivable_signals/i.test(sql)) {
      return {
        rows: [
          overrides.signals ?? {
            total_signals: '9881',
            unarchived_signals: '9881',
            archivable_signals: '9879',
            stale_open_signals: '36',
          },
        ],
        rowCount: 1,
      };
    }
    if (/GROUP BY execution_status/i.test(sql)) {
      return {
        rows: overrides.executionsByStatus ?? [
          { execution_status: 'CLOSED', count: '1153' },
          { execution_status: 'FAILED', count: '176' },
          { execution_status: 'PROTECTED', count: '1' },
          { execution_status: 'PROTECTION_FAILED', count: '1' },
        ],
        rowCount: 4,
      };
    }
    if (/verified_net_pnl/i.test(sql) && /FROM public\.trade_executions/i.test(sql)) {
      return {
        rows: [
          overrides.readiness ?? {
            open_positions: '1',
            protection_failed: '0',
            in_flight_executions: '0',
            pending_execution_jobs: '3',
            archivable_completed: '1329',
            closed_pending_reconciliation: '798',
            verified_closed_trades: '355',
            verified_net_pnl: '-42.1250',
          },
        ],
        rowCount: 1,
      };
    }
    if (/matched_trade_fills/i.test(sql) && /FROM public\.binance_demo_reconciliation_records/i.test(sql)) {
      return {
        rows: [overrides.evidence ?? { total_records: '6880', matched_trade_fills: '1194' }],
        rowCount: 1,
      };
    }
    if (/FROM public\.signal_quality_decisions/i.test(sql)) {
      return {
        rows: [overrides.quality ?? { total_decisions: '4558', archivable_decisions: '4556' }],
        rowCount: 1,
      };
    }
    if (/FROM public\.ai_advisory_tasks/i.test(sql)) {
      return {
        rows: [overrides.aiTasks ?? { pending_cnt: '4', running_cnt: '0' }],
        rowCount: 1,
      };
    }
    if (/FROM public\.square_post_queue/i.test(sql)) {
      return {
        rows: [overrides.squareQueue ?? { pending_cnt: '2', processing_cnt: '0' }],
        rowCount: 1,
      };
    }
    if (/FROM public\.high_risk_scalping_signals/i.test(sql)) {
      return {
        rows: [overrides.highRisk ?? { active_cnt: '12' }],
        rowCount: 1,
      };
    }
    if (/FROM information_schema\.tables/i.test(sql)) {
      return {
        rows: [{ table_name: 'ai_advisory_tasks' }, { table_name: 'square_post_queue' }],
        rowCount: 2,
      };
    }
    throw new Error(`Unexpected preview SQL: ${sql}`);
  };

  return { queryFn, queries };
}

test('computeCycleWinRate returns null and Unavailable until sufficient verified closed trades exist', () => {
  assert.deepEqual(computeCycleWinRate(0, 0), {
    winRate: null,
    winRateLabel: 'Unavailable',
    sufficientSample: false,
    minimumTradesRequired: 5,
    reason: 'Unavailable until at least 5 verified closed trades exist (currently 0).',
  });
  assert.equal(computeCycleWinRate(4, 4).winRate, null);
  assert.equal(computeCycleWinRate(4, 4).winRateLabel, 'Unavailable');

  const sufficient = computeCycleWinRate(3, 5);
  assert.equal(sufficient.winRate, 60);
  assert.equal(sufficient.winRateLabel, '60.0%');
  assert.equal(sufficient.sufficientSample, true);
  assert.equal(sufficient.reason, null);
});

test('getFreshCyclePreview works read-only before migration is applied', async () => {
  const { queryFn, queries } = createPreviewMockQuery({
    schema: {
      trading_cycles_tbl: null,
      ms_cycle: false,
      ms_archived: false,
      te_cycle: false,
      te_archived: false,
      sqd_cycle: false,
      sqd_archived: false,
    },
  });

  const preview = await getFreshCyclePreview({ queryFn });
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.migrationApplied, false);
  assert.equal(preview.activationAvailable, false);
  assert.equal(preview.safetyChecks.canActivate, false);
  assert.ok(preview.safetyChecks.blockers.some((b) => b.includes('20261206190000_trading_cycles.sql')));
  assert.equal(preview.changesMade.cycleActivated, false);
  assert.equal(preview.changesMade.recordsArchived, 0);
  assert.equal(preview.changesMade.exchangeBalancesAltered, false);
  assert.ok(queries.every((q) => !/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b/i.test(q.sql)));
});

test('getFreshCyclePreview reports exact isolation counts and flags protection/in-flight blockers', async () => {
  const { queryFn } = createPreviewMockQuery({
    readiness: {
      open_positions: '1',
      protection_failed: '1',
      in_flight_executions: '1',
      pending_execution_jobs: '3',
      archivable_completed: '1329',
      closed_pending_reconciliation: '798',
      verified_closed_trades: '355',
      verified_net_pnl: '-42.1250',
    },
    aiTasks: { pending_cnt: '5', running_cnt: '1' },
    squareQueue: { pending_cnt: '7', processing_cnt: '1' },
  });

  const preview = await getFreshCyclePreview({ queryFn });
  assert.equal(preview.migrationApplied, true);
  assert.equal(preview.activationAvailable, false);
  assert.equal(preview.isolationImpact.preservedOpenPositions, 1);
  assert.equal(preview.isolationImpact.preservedProtectionFailed, 1);
  assert.equal(preview.isolationImpact.pendingExecutionJobs, 3);
  assert.equal(preview.isolationImpact.staleAiTasksPending, 5);
  assert.equal(preview.isolationImpact.staleSquareJobsPending, 7);
  assert.equal(preview.safetyChecks.requiresOpenPositionAcknowledgment, true);
  assert.equal(preview.safetyChecks.blockers.length, 4);
  assert.ok(preview.safetyChecks.warnings.some((w) => w.includes('NEVER be archived or reset')));
  assert.deepEqual(preview.detectedQueueTables, ['ai_advisory_tasks', 'square_post_queue']);
});

test('activateFreshTradingCycle fails closed when approvals, confirmation phrase, or backup flags are missing', async () => {
  const unusedPool = {
    connect: async () => {
      throw new Error('DB should not be touched before input validation passes.');
    },
  };

  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'LIVE',
          adminUserId: 1,
          manualBackupConfirmed: true,
          ownerApprovalConfirmed: true,
          confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
        },
        { poolLike: unusedPool },
      ),
    (err) => err instanceof TradingCycleError && err.code === 'INVALID_ENVIRONMENT',
  );

  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'DEMO',
          adminUserId: 1,
          manualBackupConfirmed: false,
          ownerApprovalConfirmed: true,
          confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
        },
        { poolLike: unusedPool },
      ),
    (err) => err instanceof TradingCycleError && err.code === 'BACKUP_CONFIRMATION_REQUIRED',
  );

  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'DEMO',
          adminUserId: 1,
          manualBackupConfirmed: true,
          ownerApprovalConfirmed: false,
          confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
        },
        { poolLike: unusedPool },
      ),
    (err) => err instanceof TradingCycleError && err.code === 'OWNER_APPROVAL_REQUIRED',
  );

  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'DEMO',
          adminUserId: 1,
          manualBackupConfirmed: true,
          ownerApprovalConfirmed: true,
          confirmationPhrase: 'WRONG PHRASE',
        },
        { poolLike: unusedPool },
      ),
    (err) => err instanceof TradingCycleError && err.code === 'CONFIRMATION_PHRASE_MISMATCH',
  );
});

function createActivationMockPool(options = {}) {
  const executedQueries = [];
  let committed = false;
  let rolledBack = false;
  let released = false;

  const client = {
    query: async (sql, values = []) => {
      executedQueries.push({ sql, values });
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/i.test(sql.trim())) {
        if (sql.trim() === 'COMMIT') committed = true;
        if (sql.trim() === 'ROLLBACK') rolledBack = true;
        return { rows: [], rowCount: 0 };
      }
      if (/pg_advisory_xact_lock/i.test(sql)) {
        return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
      }
      if (/to_regclass\('public\.trading_cycles'\)/i.test(sql)) {
        return { rows: [schemaRow(options.schema)], rowCount: 1 };
      }
      if (/COUNT\(\*\) FILTER \(WHERE execution_status IN \('ENTRY_FILLED', 'PROTECTED'\)\)/i.test(sql)) {
        return {
          rows: [
            options.execState ?? {
              open_positions: '1',
              protection_failed: '0',
              in_flight_executions: '0',
            },
          ],
          rowCount: 1,
        };
      }
      if (/SELECT COUNT\(\*\) FILTER \(WHERE status = 'running'\)/i.test(sql)) {
        return { rows: [{ running_cnt: options.runningAi ?? '0' }], rowCount: 1 };
      }
      if (/SELECT COUNT\(\*\) FILTER \(WHERE status = 'PROCESSING'\)/i.test(sql)) {
        return { rows: [{ processing_cnt: options.processingSquare ?? '0' }], rowCount: 1 };
      }
      if (/FROM public\.trading_cycles[\s\S]*FOR UPDATE/i.test(sql)) {
        return { rows: options.existingActive ?? [], rowCount: (options.existingActive ?? []).length };
      }
      if (/COALESCE\(MAX\(cycle_number\), 0\)/i.test(sql)) {
        return { rows: [{ max_num: options.maxNum ?? 0 }], rowCount: 1 };
      }
      if (/verified_closed_trades/i.test(sql) && /FROM public\.trade_executions te/i.test(sql)) {
        return {
          rows: [
            {
              total_executions: '1329',
              closed_trades: '1153',
              verified_closed_trades: '355',
              unverified_closed_trades: '798',
              winning_trades: '150',
              losing_trades: '205',
              breakeven_trades: '0',
              open_positions: '1',
              protection_failed: '0',
              failed_executions: '176',
              cancelled_executions: '0',
              gross_realized_profit: '210.5000',
              gross_realized_loss: '252.6250',
              total_commissions: '18.2000',
              net_funding_fees: '-1.1000',
              net_realized_pnl: '-42.1250',
            },
          ],
          rowCount: 1,
        };
      }
      if (/SELECT[\s\S]*signals_cnt[\s\S]*quality_cnt/i.test(sql)) {
        return { rows: [{ signals_cnt: '9881', quality_cnt: '4558' }], rowCount: 1 };
      }
      if (/INSERT INTO public\.trading_cycles[\s\S]*'ARCHIVED'/i.test(sql)) {
        return {
          rows: [
            {
              id: '1',
              cycle_number: 1,
              cycle_key: 'DEMO-CYCLE-001',
              label: 'Baseline DEMO Cycle #1',
              environment: 'DEMO',
              started_at: '2026-11-27T00:00:00.000Z',
              ended_at: '2026-12-06T18:00:00.000Z',
              started_by: 1,
              notes: 'Initial historical baseline archived on first fresh cycle activation.',
            },
          ],
          rowCount: 1,
        };
      }
      if (/UPDATE public\.trade_executions[\s\S]*IN \('CLOSED', 'FAILED', 'REJECTED', 'CANCELLED'\)/i.test(sql)) {
        return { rows: [{ id: '10' }, { id: '11' }], rowCount: 1329 };
      }
      if (/UPDATE public\.trade_executions[\s\S]*execution_status = 'AWAITING_CONFIRMATION'/i.test(sql)) {
        return { rows: [{ id: '12' }], rowCount: 2 };
      }
      if (/AS violated_count/i.test(sql)) {
        return { rows: [{ violated_count: options.violatedCount ?? '0' }], rowCount: 1 };
      }
      if (/UPDATE public\.market_signals/i.test(sql)) {
        return { rows: [], rowCount: 9880 };
      }
      if (/UPDATE public\.signal_quality_decisions/i.test(sql)) {
        return { rows: [], rowCount: 4557 };
      }
      if (/UPDATE public\.ai_advisory_tasks/i.test(sql)) {
        return { rows: [], rowCount: 4 };
      }
      if (/UPDATE public\.square_post_queue/i.test(sql)) {
        return { rows: [], rowCount: 3 };
      }
      if (/INSERT INTO public\.trading_cycles[\s\S]*'ACTIVE'/i.test(sql)) {
        return {
          rows: [
            {
              id: '2',
              cycle_number: 2,
              cycle_key: 'DEMO-CYCLE-002',
              label: String(values[2] ?? 'Demo Cycle #2'),
              environment: 'DEMO',
              started_at: '2026-12-06T18:00:01.000Z',
              started_by: Number(values[4] ?? 1),
              notes: values[5] ?? null,
            },
          ],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected activation SQL: ${sql}`);
    },
    release: () => {
      released = true;
    },
  };

  return {
    poolLike: { connect: async () => client },
    state: () => ({ committed, rolledBack, released, executedQueries }),
  };
}

test('activateFreshTradingCycle blocks and rolls back on unresolved protection failures or unacknowledged open positions', async () => {
  const blockedProtection = createActivationMockPool({
    execState: { open_positions: '1', protection_failed: '1', in_flight_executions: '0' },
  });

  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'DEMO',
          adminUserId: 1,
          manualBackupConfirmed: true,
          ownerApprovalConfirmed: true,
          acknowledgeOpenPositionsPreserved: true,
          confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
        },
        { poolLike: blockedProtection.poolLike },
      ),
    (err) => err instanceof TradingCycleError && err.code === 'CYCLE_ACTIVATION_BLOCKED',
  );
  assert.equal(blockedProtection.state().rolledBack, true);
  assert.equal(blockedProtection.state().committed, false);
  assert.equal(blockedProtection.state().released, true);

  const unackOpen = createActivationMockPool({
    execState: { open_positions: '1', protection_failed: '0', in_flight_executions: '0' },
  });
  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'DEMO',
          adminUserId: 1,
          manualBackupConfirmed: true,
          ownerApprovalConfirmed: true,
          acknowledgeOpenPositionsPreserved: false,
          confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
        },
        { poolLike: unackOpen.poolLike },
      ),
    (err) =>
      err instanceof TradingCycleError &&
      err.blockers.some((b) => b.includes('open exchange position')),
  );
  assert.equal(unackOpen.state().rolledBack, true);
});

test('activateFreshTradingCycle aborts and rolls back if open position archival invariant is violated', async () => {
  const violated = createActivationMockPool({ violatedCount: '1' });

  await assert.rejects(
    () =>
      activateFreshTradingCycle(
        {
          environment: 'DEMO',
          adminUserId: 1,
          manualBackupConfirmed: true,
          ownerApprovalConfirmed: true,
          acknowledgeOpenPositionsPreserved: true,
          confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
        },
        { poolLike: violated.poolLike },
      ),
    (err) => err instanceof TradingCycleError && err.code === 'OPEN_POSITION_INVARIANT_VIOLATION',
  );
  assert.equal(violated.state().rolledBack, true);
  assert.equal(violated.state().committed, false);
});

test('activateFreshTradingCycle archives completed history without deletion, isolates stale jobs, and resets new cycle to zero', async () => {
  const mock = createActivationMockPool();

  const result = await activateFreshTradingCycle(
    {
      environment: 'DEMO',
      adminUserId: 7,
      label: 'Clean Post-Hub Verification Cycle',
      notes: 'Manual backup confirmed prior to transition.',
      manualBackupConfirmed: true,
      ownerApprovalConfirmed: true,
      acknowledgeOpenPositionsPreserved: true,
      confirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
    },
    { poolLike: mock.poolLike },
  );

  const state = mock.state();
  assert.equal(state.committed, true);
  assert.equal(state.rolledBack, false);
  assert.equal(state.released, true);
  assert.ok(state.executedQueries.every((q) => !/\bDELETE\b|\bTRUNCATE\b/i.test(q.sql)));

  assert.equal(result.activated, true);
  assert.equal(result.recordsDeleted, 0);
  assert.equal(result.exchangeBalancesAltered, false);
  assert.equal(result.archivedCycle.cycleKey, 'DEMO-CYCLE-001');
  assert.equal(result.archivedCycle.status, 'ARCHIVED');
  assert.equal(result.activeCycle.cycleKey, 'DEMO-CYCLE-002');
  assert.equal(result.activeCycle.status, 'ACTIVE');
  assert.equal(result.activeCycle.metrics.closedTrades, 0);
  assert.equal(result.activeCycle.metrics.netRealizedPnl, 0);
  assert.equal(result.activeCycle.metrics.winRate, null);
  assert.equal(result.activeCycle.metrics.winRateLabel, 'Unavailable');
  assert.equal(result.newCycleBaseline.winRate, null);
  assert.equal(result.newCycleBaseline.winRateLabel, 'Unavailable');
  assert.deepEqual(result.isolationCounts, {
    archivedExecutions: 1329,
    cancelledPendingExecutionJobs: 2,
    archivedSignals: 9880,
    archivedQualityDecisions: 4557,
    expiredAiTasks: 4,
    cancelledSquareJobs: 3,
    preservedOpenPositions: 1,
  });
});

test('getTradingCyclesReport returns cycle-scoped metrics and previous-cycle comparison', async () => {
  const queryFn = async (sql, values = []) => {
    if (/to_regclass\('public\.trading_cycles'\)/i.test(sql)) {
      return { rows: [schemaRow()], rowCount: 1 };
    }
    if (/FROM public\.trading_cycles[\s\S]*ORDER BY cycle_number DESC/i.test(sql)) {
      return {
        rows: [
          {
            id: '2',
            cycle_number: 2,
            cycle_key: 'DEMO-CYCLE-002',
            label: 'Demo Cycle #2',
            environment: 'DEMO',
            status: 'ACTIVE',
            started_at: '2026-12-06T18:00:00.000Z',
            ended_at: null,
            started_by: 1,
            notes: null,
            archive_summary_json: {},
          },
          {
            id: '1',
            cycle_number: 1,
            cycle_key: 'DEMO-CYCLE-001',
            label: 'Baseline DEMO Cycle #1',
            environment: 'DEMO',
            status: 'ARCHIVED',
            started_at: '2026-11-27T00:00:00.000Z',
            ended_at: '2026-12-06T18:00:00.000Z',
            started_by: 1,
            notes: null,
            archive_summary_json: {},
          },
        ],
        rowCount: 2,
      };
    }
    if (/te\.archived_cycle_id IS NULL/i.test(sql)) {
      return {
        rows: [
          {
            total_executions: '2',
            closed_trades: '2',
            verified_closed_trades: '2',
            unverified_closed_trades: '0',
            winning_trades: '2',
            losing_trades: '0',
            breakeven_trades: '0',
            open_positions: '0',
            protection_failed: '0',
            failed_executions: '0',
            cancelled_executions: '0',
            gross_realized_profit: '15.5000',
            gross_realized_loss: '0',
            total_commissions: '0.5000',
            net_funding_fees: '0',
            net_realized_pnl: '15.5000',
          },
        ],
        rowCount: 1,
      };
    }
    if (/te\.archived_cycle_id = \$2/i.test(sql) && values[1] === 1) {
      return {
        rows: [
          {
            total_executions: '12',
            closed_trades: '12',
            verified_closed_trades: '12',
            unverified_closed_trades: '0',
            winning_trades: '8',
            losing_trades: '4',
            breakeven_trades: '0',
            open_positions: '0',
            protection_failed: '0',
            failed_executions: '0',
            cancelled_executions: '0',
            gross_realized_profit: '40.0000',
            gross_realized_loss: '52.5000',
            total_commissions: '2.0000',
            net_funding_fees: '0',
            net_realized_pnl: '-12.5000',
          },
        ],
        rowCount: 1,
      };
    }
    if (/WHERE archived_cycle_id IS NULL/i.test(sql)) {
      return { rows: [{ signals_cnt: '10', quality_cnt: '8' }], rowCount: 1 };
    }
    if (/WHERE archived_cycle_id = \$1/i.test(sql)) {
      return { rows: [{ signals_cnt: '500', quality_cnt: '250' }], rowCount: 1 };
    }
    throw new Error(`Unexpected report SQL: ${sql}`);
  };

  const report = await getTradingCyclesReport({ environment: 'DEMO', cycleId: 1, queryFn });
  assert.equal(report.activeCycle.cycleKey, 'DEMO-CYCLE-002');
  assert.equal(report.activeCycle.metrics.winRate, null);
  assert.equal(report.activeCycle.metrics.winRateLabel, 'Unavailable');
  assert.equal(report.cycles.length, 2);
  assert.equal(report.selectedCycle?.cycleKey, 'DEMO-CYCLE-001');
  assert.equal(report.selectedCycle?.metrics.winRate, 66.7);
  assert.equal(report.selectedCycle?.metrics.winRateLabel, '66.7%');
  assert.deepEqual(report.comparison, {
    currentCycleKey: 'DEMO-CYCLE-002',
    previousCycleKey: 'DEMO-CYCLE-001',
    netRealizedPnlDelta: 28,
    verifiedClosedTradesDelta: -10,
    winRateDelta: null,
    profitFactorDelta: null,
    signalsCountDelta: -490,
  });
});

test('route and migration safety invariants remain intact', () => {
  const previewRoute = fs.readFileSync('app/api/admin/trade-performance/fresh-cycle-preview/route.ts', 'utf8');
  assert.match(previewRoute, /requireAdmin/);
  assert.doesNotMatch(previewRoute, /export async function POST/);
  assert.doesNotMatch(previewRoute, /activateFreshTradingCycle/);

  const cyclesRoute = fs.readFileSync('app/api/admin/trade-performance/cycles/route.ts', 'utf8');
  assert.match(cyclesRoute, /requireAdmin/);
  assert.match(cyclesRoute, /validCsrf/);

  const migrationSql = fs.readFileSync('supabase/migrations/20261206190000_trading_cycles.sql', 'utf8');
  assert.doesNotMatch(migrationSql, /^\s*(DELETE\s+FROM|TRUNCATE\b|DROP\s+TABLE\b)/im);
  assert.match(migrationSql, /REVOKE ALL ON TABLE public\.trading_cycles FROM PUBLIC, anon, authenticated/i);
});
