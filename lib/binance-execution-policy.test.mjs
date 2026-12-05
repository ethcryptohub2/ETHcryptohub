import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const sourcePath = path.join(directory, 'binance-execution-policy.ts');
const source = fs.readFileSync(sourcePath, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const sourceModule = new Module(sourcePath);
sourceModule.filename = sourcePath;
sourceModule.paths = Module._nodeModulePaths(directory);
sourceModule._compile(compiled.outputText, sourcePath);
const {
  getFullPositionTakeProfit,
  validateSignalTargetsDirection,
  assertNewEntryExecutionPolicy,
} = sourceModule.exports;

test('full-position conditional close uses TP3 rather than TP1 or TP2', () => {
  assert.equal(getFullPositionTakeProfit({ tp1: '101', tp2: '102', tp3: '103' }), '103');
  assert.equal(getFullPositionTakeProfit({ tp1: '99', tp2: '98', tp3: '97' }), '97');
});

test('refuses a full-position close target when TP3 is absent or invalid', () => {
  assert.throws(() => getFullPositionTakeProfit({ tp1: '101', tp2: '102', tp3: null }), /valid TP3/);
  assert.throws(() => getFullPositionTakeProfit({ tp1: '101', tp2: '102', tp3: '0' }), /valid TP3/);
});

test('validateSignalTargetsDirection enforces LONG and SHORT monotonic ordering', () => {
  assert.equal(
    validateSignalTargetsDirection({
      side: 'LONG',
      entryPrice: '100',
      stopLoss: '95',
      targets: { tp1: '105', tp2: '110', tp3: '115' },
    }).ok,
    true,
  );
  assert.equal(
    validateSignalTargetsDirection({
      side: 'SHORT',
      entryPrice: '0.0518',
      stopLoss: '0.05485',
      targets: { tp1: '0.049', tp2: '0.046', tp3: '0.04339' },
    }).ok,
    true,
  );
  assert.equal(
    validateSignalTargetsDirection({
      side: 'LONG',
      entryPrice: '100',
      stopLoss: '101',
      targets: { tp1: '105', tp2: '110', tp3: '115' },
    }).ok,
    false,
  );
});

test('assertNewEntryExecutionPolicy blocks new entries on PROTECTION_FAILED and symbol conflicts', () => {
  const blockedFailed = assertNewEntryExecutionPolicy({
    symbol: 'ETHUSDT',
    side: 'LONG',
    emergencyStopActive: false,
    openExecutions: [{ id: 1405, symbol: 'BULLAUSDT', side: 'SHORT', executionStatus: 'PROTECTION_FAILED', protectionStatus: 'FAILED' }],
  });
  assert.equal(blockedFailed.allowed, false);
  assert.equal(blockedFailed.reasonCode, 'PROTECTION_FAILED_CIRCUIT_BREAKER');

  const blockedOpposite = assertNewEntryExecutionPolicy({
    symbol: 'USDCUSDT',
    side: 'LONG',
    emergencyStopActive: false,
    openExecutions: [{ id: 259, symbol: 'USDCUSDT', side: 'SHORT', executionStatus: 'PROTECTED', protectionStatus: 'PROTECTED' }],
  });
  assert.equal(blockedOpposite.allowed, false);
  assert.equal(blockedOpposite.reasonCode, 'OPPOSITE_DIRECTION_SYMBOL_CONFLICT');

  const allowed = assertNewEntryExecutionPolicy({
    symbol: 'ETHUSDT',
    side: 'LONG',
    emergencyStopActive: false,
    openExecutions: [{ id: 259, symbol: 'USDCUSDT', side: 'SHORT', executionStatus: 'PROTECTED', protectionStatus: 'PROTECTED' }],
  });
  assert.equal(allowed.allowed, true);
});
