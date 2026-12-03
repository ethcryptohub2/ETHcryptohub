import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const filename = path.resolve('lib/social-automation/publishing-guard.ts');
const mod = new Module(filename);
mod.filename = filename;
mod.paths = Module._nodeModulePaths(path.dirname(filename));
mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, filename);

const { isCurrentSquareSettingsVersion } = mod.exports;

test('only queue items created under the active settings generation can auto-publish', () => {
  assert.equal(isCurrentSquareSettingsVersion(13, 13), true);
  assert.equal(isCurrentSquareSettingsVersion(12, 13), false);
  assert.equal(isCurrentSquareSettingsVersion(Number.NaN, 13), false);
  assert.equal(isCurrentSquareSettingsVersion(13, Number.POSITIVE_INFINITY), false);
});
