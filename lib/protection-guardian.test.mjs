import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessPositionProtection,
  buildAdminProtectionAlert,
  buildPositionClosureProposal,
  buildProtectionLifecycleAuditRecord,
  buildStopLossRemediationProposal,
  detectOrphanProtectionOrders,
  evaluateEntryRiskGate,
  planProtectionOrderDeduplication,
  protectionFailureEvent,
  reconcilePartialFillProtection,
  reconcileWorkerRestartProtection,
  roundQtyToStep,
  roundTriggerToTick,
  verifyMilestonesAndTrailingActivation,
} from './protection-guardian.ts';
import { validateProgressiveSlTransition } from './binance-progressive-sl-executor.ts';

// #1405 BULLAUSDT SHORT -1930, only TP3 algo present, no SL.
const bulla = { symbol: 'BULLAUSDT', positionAmt: '-1930', entryPrice: '0.0518415699482', markPrice: '0.05301540' };
const tp3Only = [{ symbol: 'BULLAUSDT', orderType: 'TAKE_PROFIT_MARKET', side: 'BUY', triggerPrice: '0.04339', algoStatus: 'NEW', algoId: 9001 }];

// #259 USDCUSDT SHORT -99, SL + TP3 + TRAILING all NEW.
const usdc259 = { symbol: 'USDCUSDT', positionAmt: '-99', entryPrice: '1.000393', markPrice: '1.00082778' };
const usdc259Algos = [
  { symbol: 'USDCUSDT', orderType: 'STOP_MARKET', side: 'BUY', triggerPrice: '1.010397', algoStatus: 'NEW', closePosition: true, algoId: 2591 },
  { symbol: 'USDCUSDT', orderType: 'TAKE_PROFIT_MARKET', side: 'BUY', triggerPrice: '0.972882', algoStatus: 'NEW', closePosition: true, algoId: 2592 },
  { symbol: 'USDCUSDT', orderType: 'TRAILING_STOP_MARKET', side: 'BUY', activatePrice: '0.9900', quantity: '99', reduceOnly: true, algoStatus: 'NEW', algoId: 2593 },
];

test('#1405: SHORT with only TP3 (Binance raw fields) and no SL -> PROTECTION_FAILED + admin warning', () => {
  const a = assessPositionProtection(bulla, tp3Only, []);
  assert.equal(a.status, 'PROTECTION_FAILED');
  assert.equal(a.hasStopLoss, false);
  assert.equal(a.hasTrailingStop, false);
  assert.equal(a.hasTakeProfit, true);
  assert.ok(a.missing.includes('STOP_LOSS'));
  assert.ok(a.adminWarning && a.adminWarning.includes('PROTECTION_FAILED'));
});

test('classic openOrders alone insufficient when empty; protection detected across openOrders + openAlgoOrders', () => {
  const missingBoth = assessPositionProtection(bulla, [], []);
  assert.equal(missingBoth.status, 'PROTECTION_FAILED');

  // Regular openOrders has STOP_MARKET while openAlgoOrders has TAKE_PROFIT_MARKET
  const regularSl = [{ symbol: 'BULLAUSDT', type: 'STOP_MARKET', side: 'BUY', stopPrice: '0.05485', origQty: '1930', reduceOnly: true, status: 'NEW', orderId: 777 }];
  const combined = assessPositionProtection(bulla, tp3Only, regularSl);
  assert.equal(combined.status, 'PROTECTED');
  assert.equal(combined.hasStopLoss, true);
  assert.equal(combined.hasTakeProfit, true);
  assert.equal(combined.openAlgoCount, 1);
  assert.equal(combined.openRegularCount, 1);
});

test('#259 USDCUSDT SHORT with SL+TP3+trailing -> PROTECTED', () => {
  const a = assessPositionProtection(usdc259, usdc259Algos, []);
  assert.equal(a.status, 'PROTECTED');
  assert.equal(a.hasStopLoss, true);
  assert.equal(a.hasTrailingStop, true);
  assert.equal(a.hasTakeProfit, true);
  assert.equal(a.hasFullStopCoverage, true);
});

test('under-sized SL quantity without closePosition is flagged PROTECTION_FAILED', () => {
  const underSizedSl = [
    { symbol: 'BULLAUSDT', orderType: 'STOP_MARKET', side: 'BUY', triggerPrice: '0.05485', quantity: '1000', reduceOnly: true, algoStatus: 'NEW', algoId: 888 },
  ];
  const a = assessPositionProtection(bulla, underSizedSl, []);
  assert.equal(a.status, 'PROTECTION_FAILED');
  assert.equal(a.quantityMismatch, true);
  assert.equal(a.hasFullStopCoverage, false);
  assert.ok(a.missing.includes('FULL_STOP_QUANTITY_COVERAGE'));
});

test('flat position -> PROTECTED, no warning when clean; orphan warning when stray orders remain', () => {
  const clean = assessPositionProtection({ symbol: 'X', positionAmt: '0', entryPrice: '1', markPrice: '1' }, [], []);
  assert.equal(clean.status, 'PROTECTED');
  assert.equal(clean.isFlat, true);
  assert.equal(clean.adminWarning, null);

  const orphaned = assessPositionProtection(
    { symbol: 'BULLAUSDT', positionAmt: '0', entryPrice: '0.05', markPrice: '0.05' },
    tp3Only,
    [],
  );
  assert.equal(orphaned.isFlat, true);
  assert.equal(orphaned.orphanOrders.length, 1);
  assert.ok(orphaned.adminWarning && orphaned.adminWarning.includes('ORPHAN_PROTECTION_DETECTED'));
});

test('#1405: buildStopLossRemediationProposal validated Demo-only with DB SL 0.05485 and fallback, #259 guarded', () => {
  // With DB recorded SL 0.05485
  const withDbSl = buildStopLossRemediationProposal({
    symbol: 'BULLAUSDT',
    executionId: 1405,
    position: bulla,
    originalStopLoss: '0.05485',
    tickSize: '0.00001',
    stepSize: '1',
    clientAlgoId: 'slremed1405dbsl',
  });
  assert.equal(withDbSl.orderPlaced, false);
  assert.equal(withDbSl.requiresSeparateOrderSpecificOwnerApproval, true);
  assert.equal(withDbSl.environment, 'DEMO');
  assert.equal(withDbSl.side, 'BUY');
  assert.equal(withDbSl.quantity, '1930');
  assert.equal(withDbSl.triggerPrice, '0.05485');
  assert.equal(withDbSl.binanceCloseAllAlgoParameters.closePosition, 'true');
  assert.equal(withDbSl.binanceCloseAllAlgoParameters.triggerPrice, '0.05485');
  assert.deepEqual(withDbSl.untouchedExecutionIds, ['259']);

  // With originalStopLoss: null (fallback 2% above mark 0.05301540 -> 0.05408)
  const fallback = buildStopLossRemediationProposal({
    symbol: 'BULLAUSDT',
    executionId: 1405,
    position: bulla,
    originalStopLoss: null,
    tickSize: '0.00001',
    stepSize: '1',
    clientAlgoId: 'slremed1405test',
  });
  assert.equal(fallback.orderPlaced, false);
  assert.equal(fallback.triggerPrice, '0.05408');
  assert.ok(Number(fallback.triggerPrice) > Number(bulla.markPrice));
  assert.ok(Number(fallback.triggerPrice) > Number(bulla.entryPrice));
  assert.ok(fallback.validation.checks.some((c) => /#259 must not be modified/.test(c)));

  // Guard refuses modifying #259 USDCUSDT
  assert.throws(() =>
    buildStopLossRemediationProposal({
      symbol: 'USDCUSDT',
      executionId: 259,
      position: usdc259,
      originalStopLoss: '1.010397',
      tickSize: '0.0001',
      stepSize: '1',
    }), /#259.*must not be modified/,
  );
});

test('rejects flat/unknown position and bad numbers', () => {
  assert.throws(() => buildStopLossRemediationProposal({ symbol: 'X', position: { symbol: 'X', positionAmt: '0', entryPrice: '1', markPrice: '1' }, tickSize: '0.01', stepSize: '0.001' }));
  assert.throws(() => buildStopLossRemediationProposal({ symbol: 'X', position: { symbol: 'X', positionAmt: '-1', entryPrice: '0', markPrice: '1' }, tickSize: '0.01', stepSize: '0.001' }));
});

test('roundTriggerToTick and roundQtyToStep use exact decimal math', () => {
  assert.equal(roundTriggerToTick(1.00082778, '0.0001', 'up'), '1.0009');
  assert.equal(roundTriggerToTick(1.00082778, '0.0001', 'down'), '1.0008');
  assert.equal(roundTriggerToTick(0.05485, '0.00001', 'up'), '0.05485');
  assert.equal(roundQtyToStep(1930.9, '1'), '1930');
});

test('partial entry and partial exit fills compute corrected remaining quantity and identify non-closePosition syncs', () => {
  const partialExit = reconcilePartialFillProtection({
    symbol: 'BULLAUSDT',
    side: 'SHORT',
    plannedEntryQty: '1930',
    filledEntryQty: '1930',
    filledExitQty: '430',
    exchangePositionAmt: '-1500',
    stepSize: '1',
    openAlgoOrders: [
      { symbol: 'BULLAUSDT', orderType: 'STOP_MARKET', side: 'BUY', closePosition: true, algoStatus: 'NEW', algoId: 1 },
      { symbol: 'BULLAUSDT', orderType: 'TRAILING_STOP_MARKET', side: 'BUY', quantity: '1930', reduceOnly: true, algoStatus: 'NEW', algoId: 2 },
    ],
  });
  assert.equal(partialExit.isPartialExit, true);
  assert.equal(partialExit.correctedProtectionQty, '1500');
  assert.deepEqual(partialExit.ordersSafeViaClosePosition, ['1']);
  assert.equal(partialExit.ordersNeedingQuantitySync.length, 1);
  assert.equal(partialExit.ordersNeedingQuantitySync[0].expectedQty, '1500');
});

test('duplicate protection order prevention blocks duplicate submission across openOrders and openAlgoOrders', () => {
  const dedup = planProtectionOrderDeduplication({
    symbol: 'USDCUSDT',
    orderType: 'STOP_MARKET',
    exitSide: 'BUY',
    openAlgoOrders: usdc259Algos,
  });
  assert.equal(dedup.allowedToProposeOrSubmit, false);
  assert.equal(dedup.matchingActiveOrders.length, 1);

  const allowedTp = planProtectionOrderDeduplication({
    symbol: 'BULLAUSDT',
    orderType: 'STOP_MARKET',
    exitSide: 'BUY',
    openAlgoOrders: tp3Only,
  });
  assert.equal(allowedTp.allowedToProposeOrSubmit, true);
});

test('verifyMilestonesAndTrailingActivation never activates trailing before verified TP1 milestone', () => {
  const preTp1 = verifyMilestonesAndTrailingActivation({
    symbol: 'BULLAUSDT',
    side: 'SHORT',
    entryPrice: '0.05184',
    stopLoss: '0.05485',
    tp1: '0.04900',
    tp2: '0.04600',
    tp3: '0.04339',
    markPrice: '0.05050',
  });
  assert.equal(preTp1.targetsValid, true);
  assert.equal(preTp1.tp1Reached, false);
  assert.equal(preTp1.canActivateTrailing, false);
  assert.equal(preTp1.lifecycleStage, 'PRE_TP1_PROTECTED');

  const atTp1 = verifyMilestonesAndTrailingActivation({
    symbol: 'BULLAUSDT',
    side: 'SHORT',
    entryPrice: '0.05184',
    stopLoss: '0.05485',
    tp1: '0.04900',
    tp2: '0.04600',
    tp3: '0.04339',
    markPrice: '0.04890',
  });
  assert.equal(atTp1.tp1Reached, true);
  assert.equal(atTp1.tp2Reached, false);
  assert.equal(atTp1.canActivateTrailing, true);
  assert.equal(atTp1.verifiedMilestone, 'TP1');
  assert.equal(atTp1.lifecycleStage, 'TP1_VERIFIED_TRAILING_ELIGIBLE');
});

test('worker-restart idempotent recovery handles #1405, #259, crash-before-DB-persist, and flat positions safely', () => {
  // #1405 missing SL -> FLAG_PROTECTION_FAILED_PROPOSE_SL + alert + audit + block new entries
  const rec1405 = reconcileWorkerRestartProtection({
    dbExecution: {
      id: 1405,
      userId: 1,
      symbol: 'BULLAUSDT',
      side: 'SHORT',
      executionStatus: 'PROTECTION_FAILED',
      protectionStatus: 'FAILED',
      plannedQuantity: '1930',
      entryPrice: '0.0518415699482',
      stopLoss: '0.05485',
      tp1: '0.04900',
      tp2: '0.04600',
      tp3: '0.04339',
      tpOrderId: '9001',
    },
    exchangePosition: bulla,
    openAlgoOrders: tp3Only,
    openOrders: [],
    tickSize: '0.00001',
    stepSize: '1',
  });
  assert.equal(rec1405.autoMutatedExchange, false);
  assert.equal(rec1405.action, 'FLAG_PROTECTION_FAILED_PROPOSE_SL');
  assert.equal(rec1405.shouldBlockNewEntries, true);
  assert.equal(rec1405.remediationProposal?.orderPlaced, false);
  assert.equal(rec1405.remediationProposal?.triggerPrice, '0.05485');
  assert.equal(rec1405.adminAlert?.severity, 'CRITICAL');
  assert.equal(rec1405.auditRecord.eventType, 'PROTECTION_FAILED_DETECTED');

  // #259 protected -> NOOP_PROTECTED
  const rec259 = reconcileWorkerRestartProtection({
    dbExecution: {
      id: 259,
      userId: 1,
      symbol: 'USDCUSDT',
      side: 'SHORT',
      executionStatus: 'PROTECTED',
      protectionStatus: 'PROTECTED',
      plannedQuantity: '99',
      entryPrice: '1.000393',
      stopLoss: '1.010397',
      tp1: '0.9900',
      tp2: '0.9800',
      tp3: '0.972882',
      slOrderId: '2591',
      tpOrderId: '2592',
      trailingOrderId: '2593',
    },
    exchangePosition: usdc259,
    openAlgoOrders: usdc259Algos,
    openOrders: [],
    tickSize: '0.0001',
    stepSize: '1',
  });
  assert.equal(rec259.action, 'NOOP_PROTECTED');
  assert.equal(rec259.shouldBlockNewEntries, false);
  assert.equal(rec259.remediationProposal, null);

  // Crash before DB persisted slOrderId -> ADOPT_EXISTING_EXCHANGE_PROTECTION (zero duplicates)
  const recCrash = reconcileWorkerRestartProtection({
    dbExecution: {
      id: 999,
      userId: 1,
      symbol: 'USDCUSDT',
      side: 'SHORT',
      executionStatus: 'ENTRY_FILLED',
      protectionStatus: 'PENDING',
      plannedQuantity: '99',
      entryPrice: '1.000393',
      stopLoss: '1.010397',
      tp1: '0.9900',
      tp2: '0.9800',
      tp3: '0.972882',
      slOrderId: null,
    },
    exchangePosition: usdc259,
    openAlgoOrders: usdc259Algos,
    openOrders: [],
    tickSize: '0.0001',
    stepSize: '1',
  });
  assert.equal(recCrash.action, 'ADOPT_EXISTING_EXCHANGE_PROTECTION');
  assert.equal(recCrash.nextDbExecutionStatus, 'PROTECTED');
});

test('evaluateEntryRiskGate enforces circuit breaker, symbol conflicts, concurrency, exposure, daily loss, and consecutive loss limits', () => {
  const baseLimits = {
    maxConcurrentPositions: 3,
    maxTotalNotionalUsd: 500,
    maxSymbolNotionalUsd: 200,
    maxDailyLossUsd: 100,
    maxConsecutiveLosses: 3,
  };

  // 1. PROTECTION_FAILED circuit breaker blocks new entries
  const blockedBy1405 = evaluateEntryRiskGate({
    candidate: { symbol: 'ETHUSDT', side: 'LONG', notionalUsd: 50 },
    emergencyStopActive: false,
    openExecutions: [
      { id: 1405, symbol: 'BULLAUSDT', side: 'SHORT', executionStatus: 'PROTECTION_FAILED', protectionStatus: 'FAILED', notionalUsd: 100 },
    ],
    riskLimits: baseLimits,
    accountState: { dailyRealizedPnlUsd: 0, consecutiveLosses: 0 },
  });
  assert.equal(blockedBy1405.allowed, false);
  assert.equal(blockedBy1405.primaryBlockCode, 'PROTECTION_FAILED_CIRCUIT_BREAKER');

  // 2. Opposite-direction and duplicate symbol conflict prevention
  const blockedOpposite = evaluateEntryRiskGate({
    candidate: { symbol: 'USDCUSDT', side: 'LONG', notionalUsd: 50 },
    emergencyStopActive: false,
    openExecutions: [
      { id: 259, symbol: 'USDCUSDT', side: 'SHORT', executionStatus: 'PROTECTED', protectionStatus: 'PROTECTED', notionalUsd: 99 },
    ],
    riskLimits: baseLimits,
    accountState: { dailyRealizedPnlUsd: 0, consecutiveLosses: 0 },
  });
  assert.equal(blockedOpposite.allowed, false);
  assert.equal(blockedOpposite.primaryBlockCode, 'SYMBOL_CONFLICT_OPPOSITE_DIRECTION');

  // 3. Concurrency, exposure, daily loss, consecutive loss limits
  const blockedLimits = evaluateEntryRiskGate({
    candidate: { symbol: 'SOLUSDT', side: 'LONG', notionalUsd: 250 },
    emergencyStopActive: false,
    openExecutions: [
      { id: 1, symbol: 'BTCUSDT', side: 'LONG', executionStatus: 'PROTECTED', protectionStatus: 'PROTECTED', notionalUsd: 100 },
      { id: 2, symbol: 'ETHUSDT', side: 'LONG', executionStatus: 'PROTECTED', protectionStatus: 'PROTECTED', notionalUsd: 100 },
      { id: 3, symbol: 'ADAUSDT', side: 'LONG', executionStatus: 'PROTECTED', protectionStatus: 'PROTECTED', notionalUsd: 100 },
    ],
    riskLimits: baseLimits,
    accountState: { dailyRealizedPnlUsd: -120, consecutiveLosses: 3 },
  });
  assert.equal(blockedLimits.allowed, false);
  const codes = blockedLimits.blockedReasons.map((r) => r.code);
  assert.ok(codes.includes('MAX_CONCURRENT_POSITIONS_REACHED'));
  assert.ok(codes.includes('MAX_TOTAL_EXPOSURE_EXCEEDED'));
  assert.ok(codes.includes('MAX_SYMBOL_EXPOSURE_EXCEEDED'));
  assert.ok(codes.includes('DAILY_LOSS_LIMIT_REACHED'));
  assert.ok(codes.includes('CONSECUTIVE_LOSS_LIMIT_REACHED'));
});

test('validateProgressiveSlTransition blocks pre-TP1 trailing stage and skips duplicate STOP_MARKET algo orders', () => {
  const baseExec = {
    symbol: 'BULLAUSDT',
    side: 'SHORT',
    stop_loss: '0.05485',
    tp1_price: '0.04900',
    tp1_reached_at: null,
    sl_order_id: '100',
    progressive_sl_order_id: null,
  };
  const trailingEval = {
    progress: 0.9,
    effectiveMaxProgress: 0.9,
    mfePrice: 0.0495,
    mfePercent: 4.5,
    stage: 'STAGE_5_TRAILING_ACTIVE',
    stageChanged: true,
    rawCandidateStopPrice: 0.0510,
    quantizedStopPrice: '0.05100',
    shouldUpdateStop: true,
    skipReason: null,
    validationDetails: {
      triggerSideValid: true,
      ratchetValid: true,
      minDistanceValid: true,
      minIntervalValid: true,
      minMovementValid: true,
    },
  };
  const blockedPreTp1 = validateProgressiveSlTransition(baseExec, trailingEval, 0.0500, []);
  assert.equal(blockedPreTp1.allowed, false);
  assert.match(blockedPreTp1.skipReason ?? '', /TP1 milestone/);

  const breakevenEval = {
    ...trailingEval,
    stage: 'STAGE_2_FEE_ADJUSTED_BREAKEVEN',
    quantizedStopPrice: '0.05179',
  };
  const duplicateStop = validateProgressiveSlTransition(baseExec, breakevenEval, 0.0500, [
    {
      algoId: 555,
      clientAlgoId: 'psl1',
      algoStatus: 'NEW',
      algoType: 'CONDITIONAL',
      symbol: 'BULLAUSDT',
      side: 'BUY',
      positionSide: 'BOTH',
      orderType: 'STOP_MARKET',
      triggerPrice: '0.05179',
    },
  ]);
  assert.equal(duplicateStop.allowed, false);
  assert.equal(duplicateStop.duplicateExistingOrderId, '555');
});

test('protectionFailureEvent, buildAdminProtectionAlert, and buildProtectionLifecycleAuditRecord emit structured payloads', () => {
  const e = protectionFailureEvent(bulla, tp3Only);
  assert.equal(e.protectionStatus, 'PROTECTION_FAILED');
  assert.equal(e.shouldBlockNewEntries, true);
  assert.ok(e.adminWarning);

  const alert = buildAdminProtectionAlert({
    executionId: 1405,
    assessment: e.assessment,
  });
  assert.equal(alert.alertType, 'PROTECTION_FAILED');
  assert.equal(alert.severity, 'CRITICAL');
  assert.equal(alert.orderPlaced, false);
  assert.equal(alert.requiresOwnerApproval, true);
  assert.deepEqual(alert.untouchedExecutionIds, ['259']);

  const audit = buildProtectionLifecycleAuditRecord({
    executionId: 1405,
    userId: 1,
    symbol: 'BULLAUSDT',
    eventType: 'PROTECTION_FAILED_DETECTED',
    side: 'BUY',
    price: '0.05485',
    quantity: '1930',
  });
  assert.equal(audit.executionId, '1405');
  assert.equal(audit.symbol, 'BULLAUSDT');
});

test('#1405 deeply in profit (mark 0.00737 vs entry 0.05184157): profit-locking SL vs position-closure proposal, #259 guarded', () => {
  const bullaDeepProfit = {
    symbol: 'BULLAUSDT',
    positionAmt: '-1930',
    entryPrice: '0.05184157',
    markPrice: '0.00737',
  };

  // 1. Profit-locking SL proposal anchored to current mark + 2% buffer
  const profitLockSl = buildStopLossRemediationProposal({
    symbol: 'BULLAUSDT',
    executionId: 1405,
    position: bullaDeepProfit,
    originalStopLoss: '0.05485',
    tickSize: '0.00001',
    stepSize: '1',
    fallbackBufferPct: 0.02,
    preferMarkAnchoredWhenInProfit: true,
    clientAlgoId: 'slremed1405profitlock',
  });
  assert.equal(profitLockSl.orderPlaced, false);
  assert.equal(profitLockSl.requiresSeparateOrderSpecificOwnerApproval, true);
  assert.equal(profitLockSl.side, 'BUY');
  assert.equal(profitLockSl.quantity, '1930');
  assert.equal(profitLockSl.triggerPrice, '0.00752');
  assert.equal(profitLockSl.evidence.isProfitLockingStop, true);
  assert.equal(profitLockSl.evidence.strategy, 'MARK_ANCHORED_PROFIT_LOCK');
  assert.ok(Number(profitLockSl.triggerPrice) > Number(bullaDeepProfit.markPrice));
  assert.ok(Number(profitLockSl.triggerPrice) < Number(bullaDeepProfit.entryPrice));

  // 2. Full MARKET reduceOnly position closure proposal
  const closure = buildPositionClosureProposal({
    symbol: 'BULLAUSDT',
    executionId: 1405,
    position: bullaDeepProfit,
    stepSize: '1',
    clientOrderId: 'close1405deepprofit',
  });
  assert.equal(closure.orderPlaced, false);
  assert.equal(closure.requiresSeparateOrderSpecificOwnerApproval, true);
  assert.equal(closure.proposalKind, 'POSITION_CLOSURE');
  assert.equal(closure.type, 'MARKET');
  assert.equal(closure.side, 'BUY');
  assert.equal(closure.reduceOnly, 'true');
  assert.equal(closure.quantity, '1930');
  assert.equal(closure.binanceMarketCloseParameters.newClientOrderId, 'close1405deepprofit');
  assert.equal(closure.evidence.inProfit, true);
  assert.equal(closure.evidence.estimatedUnrealizedPnlUsdt, '85.8301');
  assert.deepEqual(closure.untouchedExecutionIds, ['259']);

  // 3. #259 guard blocks closure proposals too
  assert.throws(() =>
    buildPositionClosureProposal({
      symbol: 'USDCUSDT',
      executionId: 259,
      position: usdc259,
      stepSize: '1',
    }), /#259.*must not be modified/,
  );
});

test('detectOrphanProtectionOrders flags 4 orphaned TRAILING_STOP_MARKET algos on flat/absent symbols without touching active positions', () => {
  const orphanAlgos = [
    { symbol: 'AKEUSDT', orderType: 'TRAILING_STOP_MARKET', side: 'BUY', algoStatus: 'NEW', algoId: 1001, reduceOnly: true },
    { symbol: 'SOPHUSDT', orderType: 'TRAILING_STOP_MARKET', side: 'BUY', algoStatus: 'NEW', algoId: 1002, reduceOnly: true },
    { symbol: 'IOSTUSDT', orderType: 'TRAILING_STOP_MARKET', side: 'SELL', algoStatus: 'NEW', algoId: 1003, reduceOnly: true },
    { symbol: 'HOTUSDT', orderType: 'TRAILING_STOP_MARKET', side: 'BUY', algoStatus: 'NEW', algoId: 1004, reduceOnly: true },
  ];

  const report = detectOrphanProtectionOrders({
    positions: [
      bulla,
      usdc259,
      { symbol: 'AKEUSDT', positionAmt: '0', entryPrice: '0', markPrice: '0' },
      // SOPHUSDT, IOSTUSDT, HOTUSDT absent from open positions snapshot (implicitly flat)
    ],
    openAlgoOrders: [...usdc259Algos, ...orphanAlgos],
    openOrders: [],
  });

  assert.equal(report.totalOrphanSymbols, 4);
  assert.equal(report.totalOrphanOrders, 4);
  assert.deepEqual(report.symbols, ['AKEUSDT', 'HOTUSDT', 'IOSTUSDT', 'SOPHUSDT']);
  assert.ok(report.adminWarning && report.adminWarning.includes('ORPHAN_PROTECTION_DETECTED'));
  for (const item of report.bySymbol) {
    assert.equal(item.orphanCount, 1);
    assert.equal(item.cancelProposals[0].orderPlaced, false);
    assert.equal(item.cancelProposals[0].requiresSeparateOrderSpecificOwnerApproval, true);
  }
});
