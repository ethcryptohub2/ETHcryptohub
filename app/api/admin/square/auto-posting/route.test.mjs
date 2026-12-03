import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function fixture(initialSettings) {
  const statements = [];
  const currentSettings = { ...initialSettings };
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('SELECT master_auto_trigger')) return { rows: [{ ...currentSettings }], rowCount: 1 };
      if (sql.includes('UPDATE public.square_settings')) {
        currentSettings.master_auto_trigger = params[0];
        currentSettings.applied_template_version += 1;
        return { rows: [{ applied_template_version: currentSettings.applied_template_version }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const filename = path.resolve('app/api/admin/square/auto-posting/route.ts');
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  mod.require = (key) => {
    if (key === 'next/server') {
      return { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } };
    }
    if (key === '../../../../../lib/auth') {
      return { AuthError: class AuthError extends Error {}, requireAdmin: async () => ({ id: 7 }) };
    }
    if (key === '../../../../../lib/http') return { validCsrf: () => true };
    if (key === '../../../../../lib/db') return { pool: () => ({ connect: async () => client }) };
    return delegate(key);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return { POST: mod.exports.POST, statements, currentSettings };
}

function request(enabled) {
  return { json: async () => ({ enabled }) };
}

test('Auto Posting cannot be enabled while Emergency Stop is active', async () => {
  const { POST, statements } = fixture({
    master_auto_trigger: false,
    emergency_stop: true,
    publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
    applied_template_version: 13,
  });
  const response = await POST(request(true));
  assert.equal(response.status, 409);
  assert.match(response.body.error, /Emergency Stop/);
  assert.ok(statements.some(({ sql }) => sql === 'ROLLBACK'));
  assert.ok(!statements.some(({ sql }) => sql.includes('UPDATE public.square_settings')));
});

test('enabling Auto Posting advances the queue generation and records an audit event', async () => {
  const { POST, statements, currentSettings } = fixture({
    master_auto_trigger: false,
    emergency_stop: false,
    publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
    applied_template_version: 13,
  });
  const response = await POST(request(true));
  assert.equal(response.status, 200);
  assert.equal(response.body.settings.master_auto_trigger, true);
  assert.equal(response.body.settings.applied_template_version, 14);
  assert.equal(currentSettings.applied_template_version, 14);
  assert.ok(statements.some(({ sql }) => sql.includes("SET master_auto_trigger=$1")));
  assert.ok(statements.some(({ sql }) => sql.includes("'AUTO_POSTING_TOGGLED'")));
  assert.ok(statements.some(({ sql }) => sql === 'COMMIT'));
});

test('Auto Posting can always be disabled while Emergency Stop is active', async () => {
  const { POST, statements, currentSettings } = fixture({
    master_auto_trigger: true,
    emergency_stop: true,
    publishing_mode: 'AUTOMATIC_PUBLIC_POSTING',
    applied_template_version: 13,
  });
  const response = await POST(request(false));
  assert.equal(response.status, 200);
  assert.equal(response.body.settings.master_auto_trigger, false);
  assert.equal(currentSettings.master_auto_trigger, false);
  assert.ok(statements.some(({ sql }) => sql === 'COMMIT'));
});
