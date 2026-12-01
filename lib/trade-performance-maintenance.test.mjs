import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(
  'lib/trade-performance-reconciliation.ts',
  'utf8'
);

const ast = ts.createSourceFile(
  'reconciliation.ts',
  source,
  ts.ScriptTarget.Latest,
  true
);

const fn = ast.statements.find(
  node =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === 'reconcileBinanceDemoReporting'
);

assert.ok(fn?.body);

const gate = fn.body.statements[0];

assert.ok(ts.isIfStatement(gate));

const gateSource = gate.getText(ast);

const lock = ast.statements.find(
  node =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === 'isReportingMigrationLocked'
);

assert.ok(lock?.body);

const lockSource = lock.getText(ast);

const script = ts.transpileModule(
  `${lockSource}
  async function probe() {
    ${gateSource}
    return 'ENGINE_ALLOWED';
  }`,
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022
    }
  }
).outputText;

async function probe(value) {

  let reads = 0;

  const env = {};

  if (value !== undefined) {
    env.SMARTEXIT_REPORTING_RECONCILIATION_PAUSED = value;
  }

  const context = vm.createContext({
    process: { env },
    getSyncCheckpoint: async () => {
      reads++;
      return {
        syncedAt: '2026-11-29T00:00:00.000Z',
        reconciledCount: 356,
        openPositionsCount: 24
      };
    }
  });

  vm.runInContext(script, context);

  return {
    result: await context.probe(),
    reads
  };
}

for (const value of [
  undefined,
  'true',
  '',
  'invalid'
]) {

  test(`Fail-closed maintenance: ${String(value)}`, async () => {

    const { result, reads } = await probe(value);

    assert.equal(result.ok, false);
    assert.equal(result.isStale, true);
    assert.equal(result.reconciledCount, 356);
    assert.equal(result.openPositionsCount, 24);
    assert.equal(reads, 1);

  });

}

test('Explicit false cannot bypass migration lock', async () => {

  const { result, reads } = await probe('false');

  assert.equal(result.ok, false);
  assert.equal(result.isStale, true);
  assert.equal(reads, 1);

});

test('Paused result preserves previous sync timestamp', async () => {

  const { result } = await probe('true');

  assert.equal(
    result.syncedAt,
    '2026-11-29T00:00:00.000Z'
  );

});

test('Maintenance gate precedes engine processing', () => {

  assert.ok(ts.isIfStatement(fn.body.statements[0]));

  assert.match(
    gateSource,
    /isReportingMigrationLocked\(\)/
  );

});

test('Explicit write approval follows maintenance', () => {
  const approval = fn.body.statements[1];

  assert.ok(ts.isIfStatement(approval));

  assert.match(
    approval.expression.getText(ast),
    /SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED\s*!==\s*['"]true['"]/
  );

  assert.ok(
    approval.thenStatement.statements.some(
      node => ts.isReturnStatement(node)
    )
  );
});

test('Admin reporting summary never starts reconciliation', () => {
  const summary = fs.readFileSync(
    'app/api/admin/trade-performance/summary/route.ts',
    'utf8'
  );

  assert.doesNotMatch(
    summary,
    /reconcileBinanceDemoReporting/
  );
});
