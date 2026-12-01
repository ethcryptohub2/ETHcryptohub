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
    node.name?.text === 'fetchBoundedHistory'
);

assert.ok(helper, 'Pagination helper missing');

const compiled = ts.transpileModule(
  helper.getText(ast),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }
).outputText;

const fetchHistory = vm.runInNewContext(
  compiled + '\nfetchBoundedHistory'
);

test('Empty history returns zero records', async () => {
  const result = await fetchHistory(
    async () => [],
    'BTCUSDT', 0, 100, 1000
  );
  assert.equal(result.length, 0);
});

test('Unsaturated response returns all records', async () => {
  const result = await fetchHistory(
    async () => [{ id: 1 }, { id: 2 }],
    'BTCUSDT', 0, 100, 1000
  );
  assert.equal(result.length, 2);
});

test('Saturated history splits without losing records', async () => {
  const records = Array.from(
    { length: 1101 },
    (_, i) => ({ id: i + 1, time: i })
  );

  let calls = 0;

  const result = await fetchHistory(
    async params => {
      calls++;
      return records.filter(row =>
        row.time >= Number(params.startTime) &&
        row.time <= Number(params.endTime)
      ).slice(0, Number(params.limit));
    },
    'BTCUSDT', 0, 1100, 1000
  );

  assert.equal(result.length, 1101);
  assert.equal(new Set(result.map(row => row.id)).size, 1101);
  assert.ok(calls > 1);
});

test('Daily windows have no gaps or overlaps', async () => {
  const windows = [];

  await fetchHistory(
    async params => {
      windows.push([
        Number(params.startTime),
        Number(params.endTime)
      ]);
      return [];
    },
    'BTCUSDT', 0, 172800000, 1000
  );

  assert.equal(windows.length, 3);

  for (let i = 1; i < windows.length; i++) {
    assert.equal(windows[i][0], windows[i - 1][1] + 1);
  }
});

test('Invalid response fails closed', async () => {
  await assert.rejects(
    fetchHistory(
      async () => ({ code: -1003 }),
      'BTCUSDT', 0, 100, 1000
    ),
    /Invalid historical exchange response/
  );
});

test('Exchange errors propagate instead of returning false success', async () => {
  await assert.rejects(
    fetchHistory(
      async () => { throw new Error('HTTP 429'); },
      'BTCUSDT', 0, 100, 1000
    ),
    /HTTP 429/
  );
});

test('Invalid date range is rejected', async () => {
  await assert.rejects(
    fetchHistory(async () => [], 'BTCUSDT', 100, 0, 1000),
    /Invalid historical synchronization range/
  );
});

test('Timestamp saturation fails without silent truncation', async () => {
  await assert.rejects(
    fetchHistory(
      async () => Array.from({ length: 1000 }, (_, id) => ({ id })),
      'BTCUSDT', 100, 100, 1000
    ),
    /Historical records exceed timestamp capacity/
  );
});

test('Request budget prevents unlimited historical polling', async () => {
  let calls = 0;

  await assert.rejects(
    fetchHistory(
      async () => { calls++; return []; },
      'BTCUSDT', 0, 86400000 * 201, 1000
    ),
    /Historical synchronization request budget exceeded/
  );

  assert.equal(calls, 200);
});