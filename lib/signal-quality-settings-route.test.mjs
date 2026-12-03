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
  mod.require = (key) => Object.hasOwn(stubs, key) ? stubs[key] : delegate(key);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return mod.exports;
}

function fixture({ admin = true, csrf = true } = {}) {
  const updates = [];
  class AuthError extends Error {
    status = 403;
  }
  const route = load('app/api/admin/signal-quality/settings/route.ts', {
    '@/lib/auth': {
      AuthError,
      requireAdmin: async () => {
        if (!admin) throw new AuthError('Admin access required.');
      },
    },
    '@/lib/db': {
      query: async (sql, values) => {
        updates.push({ sql, values });
        return { rows: [{ id: 1, minimum_quality_score: values[0], symbol_cooldown_minutes: values[4] }] };
      },
    },
    '@/lib/http': { validCsrf: async () => csrf },
  });
  return { route, updates };
}

test('settings update requires Admin and CSRF before changing database values', async () => {
  const unauthorized = fixture({ admin: false });
  const denied = await unauthorized.route.POST(new Request('https://staging.example/settings', { method: 'POST', body: '{}' }));
  assert.equal(denied.status, 403);
  assert.equal(unauthorized.updates.length, 0);

  const csrfDenied = fixture({ csrf: false });
  const csrfResponse = await csrfDenied.route.POST(new Request('https://staging.example/settings', { method: 'POST', body: '{}' }));
  assert.equal(csrfResponse.status, 403);
  assert.equal(csrfDenied.updates.length, 0);
});

test('settings accept only bounded quality controls and cannot change enforcement mode', async () => {
  const { route, updates } = fixture();
  const invalid = await route.POST(new Request('https://staging.example/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ minimumQualityScore: 101, minimumRiskReward: 2, maximumApprovedDaily: 5, maximumConsecutiveLosses: 2, symbolCooldownMinutes: 30 }),
  }));
  assert.equal(invalid.status, 422);
  assert.equal(updates.length, 0);

  const response = await route.POST(new Request('https://staging.example/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ minimumQualityScore: 80, minimumRiskReward: 2.5, maximumApprovedDaily: 4, maximumConsecutiveLosses: 3, symbolCooldownMinutes: 45 }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(updates[0].values, [80, 2.5, 4, 3, 45]);
  const updateClause = updates[0].sql.match(/SET([\s\S]*?)WHERE/i)?.[1] ?? '';
  assert.match(updateClause, /symbol_cooldown_minutes/);
  assert.doesNotMatch(updateClause, /shadow_mode|customer_enforcement_enabled|\benabled\b/i);
});

test('settings reject cooldown values outside the safe 30-60 minute range', async () => {
  const { route, updates } = fixture();
  for (const symbolCooldownMinutes of [29, 61]) {
    const response = await route.POST(new Request('https://staging.example/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        minimumQualityScore: 80,
        minimumRiskReward: 2,
        maximumApprovedDaily: 5,
        maximumConsecutiveLosses: 2,
        symbolCooldownMinutes,
      }),
    }));
    assert.equal(response.status, 422);
  }
  assert.equal(updates.length, 0);
});
