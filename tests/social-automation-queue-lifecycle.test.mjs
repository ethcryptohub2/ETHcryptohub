import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function compileTs(file, stubs = {}) {
  const filename = path.resolve(file);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  mod.require = (key) => {
    if (Object.hasOwn(stubs, key)) return stubs[key];
    if ((key === '../db' || key === '../lib/db') && Object.hasOwn(stubs, 'DB')) {
      return stubs.DB;
    }
    return delegate(key);
  };
  mod._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText,
    filename,
  );
  return mod.exports;
}

const futureIso = () => new Date(Date.now() + 3600_000).toISOString();
const pastIso = () => new Date(Date.now() - 3600_000).toISOString();

function basePayload(overrides = {}) {
  return {
    publicSignalId: 'SE-9001',
    signalSnapshotSource: 'public.market_signals',
    symbol: 'BTCUSDT',
    side: 'LONG',
    strategy: 'STANDARD',
    timeframe: '15m',
    entryPrice: '95000',
    entryZoneLow: '94900',
    entryZoneHigh: '95100',
    stopLoss: '93500',
    tp1: '98500',
    tp2: '99500',
    tp3: '101000',
    qualityScore: 90,
    riskReward: 2.5,
    achievedTargets: [],
    marketObservationOnly: true,
    generatedAt: new Date().toISOString(),
    expiresAt: futureIso(),
    eventTimestamp: new Date().toISOString(),
    ...overrides,
  };
}

import * as signalQualitySupervisor from '../lib/signal-quality-supervisor.ts';

function makeEligibility(queryFn) {
  return compileTs('lib/social-automation/signal-eligibility.ts', {
    DB: { query: queryFn },
    '../ai-hub-signal-supervisor': { isAiHubSignalSupervisorRequested: () => false },
    '../signal-quality-supervisor': signalQualitySupervisor,
  }).verifySquareSignalEligibility;
}

test('Square lifecycle rejects terminal, missing-quality, expired, duplicate, and ambiguous signals', async () => {
  // 1. Eligible signal -> eligible: true
  const eligibleFn = makeEligibility(async (sql) => {
    if (sql.includes('FROM public.market_signals')) {
      return { rows: [{ id: '9001', status: 'ACTIVE', entry_status: 'OPEN', symbol: 'BTCUSDT', timeframe: '15m', side: 'LONG', scanner_type: 'STANDARD', entry_price: '95000', entry_zone_low: '94900', entry_zone_high: '95100', initial_stop: '93500', tp1: '98500', tp2: '99500', tp3: '101000', latest_price: '95010', generated_at: new Date().toISOString(), expires_at: futureIso(), archived_cycle_id: null }] };
    }
    if (sql.includes('FROM public.signal_quality_decisions')) {
      return { rows: [{ id: '1', decision_status: 'APPROVE', deterministic_approved: true, quality_score: 90, risk_reward: '2.5', ai_advisory: { source: 'AI_HUB', verdict: 'APPROVE' } }] };
    }
    if (sql.includes('FROM public.signal_quality_settings')) {
      return { rows: [{ ai_assisted_publishing_enabled: false }] };
    }
    return { rows: [] };
  });
  const eligible = await eligibleFn({ queueId: '1', signalId: '9001', eventId: '1', eventType: 'ENTRY_READY', payload: basePayload(), maximumSignalAgeSeconds: 300 });
  assert.equal(eligible.eligible, true, JSON.stringify(eligible.reasons));

  // 2. Missed / Expired / Stop-loss / Invalidated / Ambiguous terminal states -> blocked
  for (const status of ['MISSED', 'EXPIRED', 'STOP_LOSS_HIT', 'ENTRY_INVALIDATED', 'AMBIGUOUS']) {
    const fn = makeEligibility(async (sql) => {
      if (sql.includes('FROM public.market_signals')) {
        return { rows: [{ id: '9002', status, symbol: 'BTCUSDT', timeframe: '15m', side: 'LONG', scanner_type: 'STANDARD', entry_price: '95000', entry_zone_low: '94900', entry_zone_high: '95100', initial_stop: '93500', tp1: '96500', tp2: '98000', tp3: '99500', latest_price: '95010', generated_at: pastIso(), expires_at: futureIso(), archived_cycle_id: null }] };
      }
      if (sql.includes('FROM public.signal_quality_decisions')) {
        return { rows: [{ id: '1', decision_status: 'APPROVE', deterministic_approved: true, quality_score: 90, risk_reward: '2.5', ai_advisory: { verdict: 'APPROVE' } }] };
      }
      return { rows: [] };
    });
    const res = await fn({ queueId: '2', signalId: '9002', eventId: '2', eventType: 'ENTRY_READY', payload: basePayload(), maximumSignalAgeSeconds: 300 });
    assert.equal(res.eligible, false, `Expected ${status} to be ineligible`);
  }

  // 3. Missing quality decision -> blocked
  const missingFn = makeEligibility(async (sql) => {
    if (sql.includes('FROM public.market_signals')) {
      return { rows: [{ id: '9003', status: 'ACTIVE', symbol: 'BTCUSDT', timeframe: '15m', side: 'LONG', scanner_type: 'STANDARD', entry_price: '95000', entry_zone_low: '94900', entry_zone_high: '95100', initial_stop: '93500', tp1: '96500', tp2: '98000', tp3: '99500', latest_price: '95010', generated_at: new Date().toISOString(), expires_at: futureIso(), archived_cycle_id: null }] };
    }
    return { rows: [] };
  });
  const missingQuality = await missingFn({ queueId: '3', signalId: '9003', eventId: '3', eventType: 'ENTRY_READY', payload: basePayload(), maximumSignalAgeSeconds: 300 });
  assert.equal(missingQuality.eligible, false);
  assert.ok(missingQuality.reasons.includes('QUALITY_DECISION_MISSING'));

  // 4. Duplicate published event -> blocked
  const dupFn = makeEligibility(async (sql) => {
    if (sql.includes('FROM public.market_signals')) {
      return { rows: [{ id: '9004', status: 'ACTIVE', symbol: 'BTCUSDT', timeframe: '15m', side: 'LONG', scanner_type: 'STANDARD', entry_price: '95000', entry_zone_low: '94900', entry_zone_high: '95100', initial_stop: '93500', tp1: '96500', tp2: '98000', tp3: '99500', latest_price: '95010', generated_at: new Date().toISOString(), expires_at: futureIso(), archived_cycle_id: null }] };
    }
    if (sql.includes('FROM public.signal_quality_decisions')) {
      return { rows: [{ id: '1', decision_status: 'APPROVE', deterministic_approved: true, quality_score: 90, risk_reward: '2.5', ai_advisory: { verdict: 'APPROVE' } }] };
    }
    if (sql.includes('FROM public.square_post_history')) {
      return { rows: [{ id: '99' }] };
    }
    return { rows: [] };
  });
  const duplicate = await dupFn({ queueId: '4', signalId: '9004', eventId: '4', eventType: 'ENTRY_READY', payload: basePayload(), maximumSignalAgeSeconds: 300 });
  assert.equal(duplicate.eligible, false);
});
