import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrankfurterRates, loadReferenceFactsWith } from './reference-data.ts';

const series = [
  { date: '2026-12-09', base: 'EUR', quote: 'USD', rate: 1.1 },
  { date: '2026-12-10', base: 'EUR', quote: 'USD', rate: 1.12 },
];

test('Frankfurter array rows keep the requested quote', () => {
  assert.deepEqual(parseFrankfurterRates([...series, { date: '2026-12-10', base: 'EUR', quote: 'JPY', rate: 160 }], 'USD'), [
    { date: '2026-12-09', close: 1.1 },
    { date: '2026-12-10', close: 1.12 },
  ]);
});

test('a failed database cache write still returns the fetched series', async () => {
  let writes = 0;
  const text = await loadReferenceFactsWith('EUR/USD', {
    fetchImpl: async () => new Response(JSON.stringify(series), { status: 200, headers: { 'content-type': 'application/json' } }),
    readCache: async () => { throw new Error('cache unread'); },
    writeCache: async () => { writes += 1; throw new Error('cache write failed'); },
  });
  assert.equal(writes, 1);
  assert.match(text, /value 1\.12/);
  assert.match(text, /ECB statistics/);
});

test('a timed-out Frankfurter request uses the cached series', async () => {
  const text = await loadReferenceFactsWith('GBP/JPY', {
    fetchImpl: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
    readCache: async () => [{ date: '2026-12-09', close: 190.1 }, { date: '2026-12-10', close: 191.4 }],
    writeCache: async () => { throw new Error('must not write a failed fetch'); },
  });
  assert.match(text, /value 191\.4/);
  assert.match(text, /Cached after the live request was unavailable/);
});

test('equity and ETF tickers do not call Yahoo Finance or any other network source', async () => {
  for (const ticker of ['SOXL', 'AAPL', 'NVDA', 'TSLA', 'MSFT', 'CAT']) {
    const text = await loadReferenceFactsWith(ticker, {
      fetchImpl: async () => { throw new Error('network must not be called for ' + ticker); },
      readCache: async () => { throw new Error('cache must not be read'); },
      writeCache: async () => { throw new Error('cache must not be written'); },
    });
    assert.equal(text, null);
  }
});

test('gold uses the Frankfurter metal series and survives a cache write failure', async () => {
  const payload = [
    { date: '2026-12-09', base: 'XAU', quote: 'USD', rate: 3700 },
    { date: '2026-12-10', base: 'XAU', quote: 'USD', rate: 3773.92 },
  ];
  const text = await loadReferenceFactsWith('XAU/USD', {
    fetchImpl: async (url) => {
      assert.match(url, /\/v2\/rates\?/);
      assert.doesNotMatch(url, /providers\/ecb/);
      return new Response(JSON.stringify(payload), { status: 200 });
    },
    writeCache: async () => { throw new Error('db down'); },
  });
  assert.match(text, /value 3773\.92/);
  assert.match(text, /not for transactions/);
});
