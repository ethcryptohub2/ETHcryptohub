import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(
  new URL('./trade-performance-reconciliation.ts', import.meta.url),
  'utf8'
);

const ast = ts.createSourceFile(
  'reconciliation.ts',
  source,
  ts.ScriptTarget.Latest,
  true
);

const helper = ast.statements.find(
  node =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === 'validateFinancialFill'
);

assert.ok(helper, 'Financial validator missing');

const compiled = ts.transpileModule(
  helper.getText(ast),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }
).outputText;

const validate = vm.runInNewContext(
  compiled + '\nvalidateFinancialFill'
);

const valid = {
  price: '100.25',
  qty: '0.5',
  commission: '0.02',
  commissionAsset: 'USDT',
  realizedPnl: '1.25',
  time: 1796000000000,
};

test('Valid exchange fill is accepted', () => {
  assert.doesNotThrow(() => validate(valid));
});

test('Explicit zero commission is accepted', () => {
  assert.doesNotThrow(() =>
    validate({ ...valid, commission: 0 })
  );
});

test('Explicit zero realized PnL is accepted', () => {
  assert.doesNotThrow(() =>
    validate({ ...valid, realizedPnl: 0 })
  );
});

for (const [name, patch] of [
  ['Missing commission', { commission: undefined }],
  ['Null commission', { commission: null }],
  ['Empty commission', { commission: '' }],
  ['Non-USDT commission', { commissionAsset: 'BNB' }],
  ['Missing commission asset', { commissionAsset: undefined }],
  ['Invalid commission', { commission: 'invalid' }],
  ['Zero quantity', { qty: 0 }],
  ['Negative quantity', { qty: -1 }],
  ['Invalid price', { price: 'invalid' }],
  ['Zero price', { price: 0 }],
  ['Missing realized PnL', { realizedPnl: undefined }],
  ['Invalid realized PnL', { realizedPnl: 'invalid' }],
  ['Null realized PnL', { realizedPnl: null }],
  ['Empty realized PnL', { realizedPnl: '' }],
  ['Missing timestamp', { time: undefined }],
  ['Invalid timestamp', { time: -1 }],
  ['Fractional timestamp', { time: 1.5 }],
]) {
  test(`${name} is rejected`, () => {
    assert.throws(
      () => validate({ ...valid, ...patch }),
      /Incomplete or unsupported financial fill evidence/
    );
  });
}