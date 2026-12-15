import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function load(file, stubs) {
  const filename = path.resolve(file);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  mod.require = (key) => {
    if (!Object.hasOwn(stubs, key)) return delegate(key);
    const stub = stubs[key];
    if (stub && typeof stub === 'object' && (key === './db' || key.endsWith('/db'))) {
      if (typeof stub.query === 'function' && typeof stub.authQuery !== 'function') stub.authQuery = stub.query;
      if (typeof stub.pool === 'function' && typeof stub.authPool !== 'function') stub.authPool = stub.pool;
    }
    return stub;
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return mod.exports;
}

test('customer notification API filters new-signal notifications by shared quality approval', async () => {
  const statements = [];
  const route = load('app/api/notifications/route.ts', {
    '../../../lib/auth': {
      AuthError: class extends Error {},
    },
    '../../../lib/db': {
      query: async (sql) => {
        statements.push(sql);
        return { rows: [] };
      },
    },
    '../../../lib/http': { validCsrf: () => true },
    '../../../lib/subscriptions': {
      requirePremiumUser: async () => ({ user: { id: 17 } }),
      SubscriptionError: class extends Error {},
    },
  });

  const response = await route.GET();
  assert.equal(response.status, 200);
  assert.equal(statements.length, 2);
  for (const sql of statements) {
    assert.match(sql, /public\.signal_quality_allows\(s\.id\)/);
    assert.match(sql, /e\.event_type NOT IN \('NEW_SIGNAL', 'SIGNAL_GENERATED', 'SIGNAL_UPDATED'\)/);
  }
});
