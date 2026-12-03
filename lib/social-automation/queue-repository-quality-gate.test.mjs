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

function fixture() {
  const statements = [];
  const client = {
    query: async (sql) => {
      statements.push(sql);
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const repository = load('lib/social-automation/queue-repository.ts', {
    '../db': { pool: () => ({ connect: async () => client }) },
  });
  return { repository, statements };
}

test('scheduled and manual Square claims share the quality enforcement predicate', async () => {
  const { repository, statements } = fixture();
  await repository.claimNextSquareJob('worker-test');
  await repository.claimSpecificSquareJobForManualPublish('queue-test', 'admin-test');

  const claims = statements.filter((sql) => sql.includes('UPDATE public.square_post_queue q') ||
    (sql.includes('UPDATE public.square_post_queue') && sql.includes('lease_owner=$2')));
  assert.equal(claims.length, 2);
  assert.match(claims[0], /public\.signal_quality_allows\(event\.signal_id\)/);
  assert.match(claims[1], /public\.signal_quality_allows\(event\.signal_id\)/);
});
