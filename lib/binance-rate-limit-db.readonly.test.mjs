import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const sourcePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'binance-rate-limit-db.ts');
const source = fs.readFileSync(sourcePath, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
});
const calls = [];
let rows = [];
const routeModule = new Module(sourcePath);
routeModule.filename = sourcePath;
routeModule.paths = Module._nodeModulePaths(path.dirname(sourcePath));
const originalLoad = Module._load;

try {
  Module._load = function load(request, parent, isMain) {
    if (request === './db') {
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          return { rows };
        },
        authQuery(sql, params) {
          calls.push({ sql, params });
          return { rows };
        },
      };
    }
    if (request === './binance-rate-limit') {
      return { binanceRateLimiter: { registerPersistence() {}, async hydrate() { return {}; } } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  routeModule._compile(compiled.outputText, sourcePath);
} finally {
  Module._load = originalLoad;
}

test('persisted cooldown diagnostics use SELECT only and derive expiry without mutating runtime state', async () => {
  const now = Date.parse('2026-12-11T00:00:00.000Z');
  rows = [{
    value_json: {
      state: 'OPEN',
      statusCode: 418,
      cooldownUntil: now - 1,
      consecutiveTrips: 2,
      reason: 'sensitive diagnostic detail',
    },
  }];
  calls.length = 0;

  const result = await routeModule.exports.readPersistedBinanceCooldownSnapshot(now);

  assert.equal(result.persistedState, 'OPEN');
  assert.equal(result.state, 'HALF_OPEN');
  assert.equal(result.reasonPresent, true);
  assert.equal('reason' in result, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql.trim(), /^SELECT\b/i);
  assert.doesNotMatch(calls[0].sql, /\b(?:INSERT|UPDATE|DELETE|UPSERT)\b/i);
});

test('missing persisted cooldown remains distinguishable from a recorded closed circuit', async () => {
  rows = [];
  calls.length = 0;

  const result = await routeModule.exports.readPersistedBinanceCooldownSnapshot(0);

  assert.equal(result.recorded, false);
  assert.equal(result.state, null);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql.trim(), /^SELECT\b/i);
});
