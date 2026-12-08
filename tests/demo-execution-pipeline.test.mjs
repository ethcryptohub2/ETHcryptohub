import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSignalAutoExecution } from '../lib/auto-execution-diagnostics.ts';
import { classifyDemoSkipReason, isMarkPriceWithinEntryZone } from '../lib/trading-execution.ts';

test('Offline Demo Execution Pipeline: LIVE trading locked fail-closed, DEMO eligible when armed', () => {
  const baseSignal = {
    status: 'READY',
    side: 'LONG',
    hasSetup: true,
    score: 84,
    entryPrice: 95000,
    currentMarkPrice: 95020,
    tp1: 96500,
    entryZoneLow: 94800,
    entryZoneHigh: 95200,
    isExpired: false,
    workerActive: true,
    autoTradingEnabled: true,
    exchangeEnabled: true,
    hasCredentials: true,
    emergencyStop: false,
    existingExecution: false,
  };

  // 1. LIVE environment must always fail closed
  const liveAttempt = evaluateSignalAutoExecution({ ...baseSignal, environment: 'LIVE' });
  assert.equal(liveAttempt.code, 'LIVE_TRADING_LOCKED');
  assert.equal(liveAttempt.category, 'LOCKED');

  // 2. Emergency stop blocks execution
  const emergency = evaluateSignalAutoExecution({ ...baseSignal, environment: 'DEMO', emergencyStop: true });
  assert.equal(emergency.code, 'EMERGENCY_STOP_ACTIVE');
  assert.equal(emergency.category, 'BLOCKED');

  // 3. Duplicate execution prevented
  const duplicate = evaluateSignalAutoExecution({ ...baseSignal, environment: 'DEMO', existingExecution: true });
  assert.equal(duplicate.code, 'EXECUTED_DEMO');

  // 4. Valid DEMO / TESTNET armed admission
  const demoArmed = evaluateSignalAutoExecution({ ...baseSignal, environment: 'DEMO' });
  assert.equal(demoArmed.code, 'READY_TO_DISPATCH');
  assert.equal(demoArmed.category, 'ARMED');

  const testnetArmed = evaluateSignalAutoExecution({ ...baseSignal, environment: 'TESTNET' });
  assert.equal(testnetArmed.code, 'READY_TO_DISPATCH');
  assert.equal(testnetArmed.category, 'ARMED');
});

test('Offline Demo Execution Pipeline: blocks missing credentials, expired entry, and TP1-already-crossed signals', () => {
  const missingCreds = evaluateSignalAutoExecution({
    status: 'READY',
    side: 'SHORT',
    hasSetup: true,
    environment: 'DEMO',
    hasCredentials: false,
  });
  assert.equal(missingCreds.code, 'DEMO_CREDENTIALS_MISSING');

  const tp1Crossed = evaluateSignalAutoExecution({
    status: 'READY',
    side: 'LONG',
    hasSetup: true,
    environment: 'DEMO',
    currentMarkPrice: 97000,
    tp1: 96500,
  });
  assert.equal(tp1Crossed.code, 'ENTRY_EXPIRED');
});

test('Entry-price range revalidation rejects out-of-range or invalid bounds', () => {
  assert.equal(isMarkPriceWithinEntryZone(95000, 94800, 95200), true);
  assert.equal(isMarkPriceWithinEntryZone(94800, 94800, 95200), true);
  assert.equal(isMarkPriceWithinEntryZone(95200, 94800, 95200), true);
  assert.equal(isMarkPriceWithinEntryZone(94799.99, 94800, 95200), false);
  assert.equal(isMarkPriceWithinEntryZone(95200.01, 94800, 95200), false);
  assert.equal(isMarkPriceWithinEntryZone(NaN, 94800, 95200), false);
  assert.equal(isMarkPriceWithinEntryZone(95000, 95200, 94800), false);
  assert.equal(isMarkPriceWithinEntryZone(95000, 0, 95200), false);
});

test('Demo telemetry skip-reason classifier maps all required skip codes', () => {
  assert.equal(
    classifyDemoSkipReason("PRICE_OUTSIDE_ENTRY_RANGE: Current Binance mark price (95300) is outside this signal's valid entry zone [94800, 95200]."),
    'PRICE_OUTSIDE_ENTRY_RANGE',
  );
  assert.equal(
    classifyDemoSkipReason("Current Binance mark price is outside this signal's valid entry zone."),
    'PRICE_OUTSIDE_ENTRY_RANGE',
  );
  assert.equal(
    classifyDemoSkipReason('AI_NOT_APPROVED: Signal BTCUSDT is not AI-approved (decision=WAIT).'),
    'AI_NOT_APPROVED',
  );
  assert.equal(
    classifyDemoSkipReason('DAILY_EXECUTION_CAP: Daily Demo execution cap (5/day) reached.'),
    'DAILY_EXECUTION_CAP',
  );
  assert.equal(
    classifyDemoSkipReason('MAX_OPEN_POSITIONS: STANDARD has reached its maximum concurrent open Demo position limit (3).'),
    'MAX_OPEN_POSITIONS',
  );
  assert.equal(
    classifyDemoSkipReason('The strategy maximum daily loss has been reached.'),
    'DAILY_LOSS_LIMIT',
  );
  assert.equal(
    classifyDemoSkipReason('An open position already exists for this pair.'),
    'DUPLICATE_SYMBOL',
  );
  assert.equal(
    classifyDemoSkipReason('MAX_COMBINED_EXPOSURE: Combined Demo open exposure ($500 max) would be exceeded.'),
    'MAX_COMBINED_EXPOSURE',
  );
});
