import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageSlice, limitedFetch } from './coverage.mjs';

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
