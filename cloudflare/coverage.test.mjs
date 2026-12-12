import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageSlice, limitedFetch, planCoverageSlice } from './coverage.mjs';

test('never follows redirects, contacts Binance or exceeds 18 provider calls', async () => {
  let count = 0;
  const request = limitedFetch(async (_, init) => {
    assert.equal(init.redirect, 'error');
    count++;
    return new Response('');
  });
  await assert.rejects(request('https://api.binance.com'));
  for (let n = 0; n < 18; n++) await request('https://www.okx.com');
  await assert.rejects(request('https://api.bybit.com'));
  assert.equal(count, 18);
});

test('provider throttling ends attempts on that host for the slice', async () => {
  const request = limitedFetch(async () => new Response('', { status: 429 }));
  await request('https://www.okx.com');
  await assert.rejects(request('https://www.okx.com'));
  await request('https://api.gateio.ws');
});

test('slice has at most two distinct symbols and no orders', async () => {
  await assert.rejects(coverageSlice(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']));
  await assert.rejects(coverageSlice(['BTCUSDT', 'BTCUSDT']));
  const rows = await coverageSlice(['AAAUSDT', 'BBBUSDT'], async () => new Response('', { status: 503 }));
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => !r.provider && r.diagnostics.length > 0));
});

test('coverage schedule resumes in bounded ordered slices without mutating its universe', () => {
  const universe = ['AAAUSDT', 'BBBUSDT', 'CCCUSDT', 'DDDUSDT', 'EEEUSDT'];
  const first = planCoverageSlice(universe);
  const second = planCoverageSlice(universe, first.nextCursor);
  const third = planCoverageSlice(universe, second.nextCursor);

  assert.deepEqual(first, { symbols: ['AAAUSDT', 'BBBUSDT'], nextCursor: 2, done: false });
  assert.deepEqual(second, { symbols: ['CCCUSDT', 'DDDUSDT'], nextCursor: 4, done: false });
  assert.deepEqual(third, { symbols: ['EEEUSDT'], nextCursor: 5, done: true });
  assert.deepEqual(universe, ['AAAUSDT', 'BBBUSDT', 'CCCUSDT', 'DDDUSDT', 'EEEUSDT']);
});

test('coverage schedule rejects invalid universes and cursors', () => {
  assert.deepEqual(planCoverageSlice([], 0), { symbols: [], nextCursor: 0, done: true });
  assert.throws(() => planCoverageSlice(['AAAUSDT', 'AAAUSDT']));
  assert.throws(() => planCoverageSlice(['not-a-symbol']));
  assert.throws(() => planCoverageSlice(['AAAUSDT'], -1));
  assert.throws(() => planCoverageSlice(['AAAUSDT'], 1.5));
  assert.throws(() => planCoverageSlice(['AAAUSDT'], 2));
  assert.throws(() => planCoverageSlice(Array.from({ length: 522 }, (_, i) => `A${i}USDT`)));
});
