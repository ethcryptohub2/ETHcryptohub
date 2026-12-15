import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scannerCycleStateAfterRotation,
  selectScannerCycleSymbols,
} from '../lib/scanner-scheduler.ts';

test('a 579-symbol failover rotation visits every symbol once and stays partial until the wrap', () => {
  const symbols = Array.from({ length: 579 }, (_, index) => `S${index}`);
  const seen = [];
  let cursor = 0;
  let cycles = 0;
  while (cycles < 200) {
    const rotation = selectScannerCycleSymbols(symbols, cursor, {
      failoverActive: true,
      maxSymbolsThisCycle: 16,
    });
    assert.ok(rotation.cycleSymbols.length > 0);
    assert.ok(rotation.cycleSymbols.length <= 6);
    const state = scannerCycleStateAfterRotation('COMPLETED', true, rotation.nextCursor, rotation.cycleSymbols.length);
    seen.push(...rotation.cycleSymbols);
    cursor = rotation.nextCursor;
    cycles += 1;
    if (cursor === 0) {
      assert.equal(state, 'COMPLETED');
      break;
    }
    assert.equal(state, 'PARTIAL');
  }
  assert.equal(cursor, 0);
  assert.equal(seen.length, 579);
  assert.equal(new Set(seen).size, 579);
  assert.deepEqual(seen, symbols);
  assert.equal(cycles, 97);
});

test('an unfinished failover slice cannot be reported as a completed universe wrap', () => {
  const symbols = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const first = selectScannerCycleSymbols(symbols, 0, { failoverActive: true, maxSymbolsThisCycle: 6 });
  assert.deepEqual(first.cycleSymbols, ['A', 'B', 'C', 'D', 'E', 'F']);
  assert.equal(first.nextCursor, 6);
  assert.equal(scannerCycleStateAfterRotation('COMPLETED', true, first.nextCursor, first.cycleSymbols.length), 'PARTIAL');
  const second = selectScannerCycleSymbols(symbols, first.nextCursor, { failoverActive: true, maxSymbolsThisCycle: 6 });
  assert.deepEqual(second.cycleSymbols, ['G']);
  assert.equal(second.nextCursor, 0);
  assert.equal(scannerCycleStateAfterRotation('ERROR', true, second.nextCursor, second.cycleSymbols.length), 'ERROR');
});
