import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const filename = path.resolve('lib/staging-demo-safety.ts');
const mod = new Module(filename);
mod.filename = filename;
mod.paths = Module._nodeModulePaths(path.dirname(filename));
mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, filename);

const { isStagingDemoAutoEntryEnabled } = mod.exports;

function withEnvironment(values, callback) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Staging automatic Demo entries fail closed unless explicitly enabled', () => {
  withEnvironment({
    SMARTEXIT_DEPLOYMENT_ENV: 'staging',
    SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED: undefined,
  }, () => assert.equal(isStagingDemoAutoEntryEnabled(), false));
  withEnvironment({
    SMARTEXIT_DEPLOYMENT_ENV: 'STAGING',
    SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED: 'true',
  }, () => assert.equal(isStagingDemoAutoEntryEnabled(), true));
});

test('the Staging-only pause does not change other deployment environments', () => {
  withEnvironment({
    SMARTEXIT_DEPLOYMENT_ENV: 'production',
    SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED: undefined,
  }, () => assert.equal(isStagingDemoAutoEntryEnabled(), true));
});

test('unknown deployment environment fails closed for automatic Demo entries', () => {
  withEnvironment({
    SMARTEXIT_DEPLOYMENT_ENV: undefined,
    SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED: 'true',
  }, () => assert.equal(isStagingDemoAutoEntryEnabled(), false));
});
