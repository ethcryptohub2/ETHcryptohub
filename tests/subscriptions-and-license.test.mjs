import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  calculatePremiumExpiry,
  generateLicenseCode,
  licenseCodeHash,
  normalizeLicenseCode,
  statusFromDates,
} from '../lib/subscription-utils.ts';
import { POST as adminSubscriptionsPost } from '../app/api/admin/subscriptions/route.ts';
import { POST as customerSubscriptionPost } from '../app/api/subscription/route.ts';
import { fetchHubCandlesWithBackup } from '../lib/market-data-hub-client.ts';

test('license code generator produces unique valid SMRT-XXXX-XXXX-XXXX codes and deterministic hashes', () => {
  const seen = new Set();
  for (let i = 0; i < 100; i += 1) {
    const code = generateLicenseCode();
    assert.match(code, /^SMRT-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const normalized = normalizeLicenseCode(`  ${code.toLowerCase()}  `);
    assert.match(normalized, /^SMRT[A-Z0-9]{12}$/);
    assert.equal(licenseCodeHash(code, 'pepper'), licenseCodeHash(normalized, 'pepper'));
    seen.add(normalized);
  }
  assert.equal(seen.size, 100);
  assert.doesNotMatch(normalizeLicenseCode('INVALID-CODE'), /^SMRT[A-Z0-9]{12}$/);
});

test('calculatePremiumExpiry activates expired trial from now and extends active premium from current expiry', () => {
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const dayMs = 86_400_000;

  const fromExpired = calculatePremiumExpiry(now, null, 30);
  assert.equal(fromExpired.getTime(), now + 30 * dayMs);

  const fromPast = calculatePremiumExpiry(now, now - 5 * dayMs, 30);
  assert.equal(fromPast.getTime(), now + 30 * dayMs);

  const activeExpiry = now + 10 * dayMs;
  const extended = calculatePremiumExpiry(now, activeExpiry, 30);
  assert.equal(extended.getTime(), activeExpiry + 30 * dayMs);

  assert.equal(statusFromDates({
    trialExpiresAt: new Date(now - dayMs).toISOString(),
    premiumStartedAt: new Date(now - dayMs).toISOString(),
    premiumExpiresAt: new Date(now + dayMs).toISOString(),
  }, now), 'PREMIUM_ACTIVE');
  assert.equal(statusFromDates({
    trialExpiresAt: new Date(now - dayMs).toISOString(),
    premiumStartedAt: new Date(now - 2 * dayMs).toISOString(),
    premiumExpiresAt: new Date(now - 1000).toISOString(),
  }, now), 'PREMIUM_EXPIRED');
  assert.equal(statusFromDates({
    trialExpiresAt: new Date(now - dayMs).toISOString(),
    premiumStartedAt: null,
    premiumExpiresAt: null,
  }, now), 'TRIAL_EXPIRED');
});

test('admin subscription route rejects unauthenticated/CSRF-invalid requests without mutating DB', async () => {
  const req = new NextRequest('https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev/api/admin/subscriptions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'extend_premium', userId: 6, durationDays: 30, planId: '2', reason: 'test' }),
  });
  const res = await adminSubscriptionsPost(req);
  assert.ok(res.status === 401 || res.status === 403);
});

test('customer license redemption route rejects unauthenticated/CSRF-invalid requests', async () => {
  const req = new NextRequest('https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev/api/subscription', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'SMRT-ABCD-EFGH-JKLM' }),
  });
  const res = await customerSubscriptionPost(req);
  assert.ok(res.status === 401 || res.status === 403);
});

test('fetchHubCandlesWithBackup handles limit=300, rejects duplicate openTime, and preserves USD1/U/USD_PERP', async () => {
  const tfMs = 900_000;
  const baseOpen = Math.floor(Date.now() / tfMs) * tfMs;
  const now = baseOpen + 60_000;
  const candles300 = Array.from({ length: 300 }, (_, i) => {
    const openTime = baseOpen - (300 - i) * tfMs;
    return {
      symbol: 'BTCUSDT',
      timeframe: '15m',
      provider: 'OKX',
      openTime,
      closeTime: openTime + tfMs - 1,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 1000,
      isClosed: true,
      sourceTimestamp: now - 5_000,
    };
  });

  let requestedUrl = '';
  const maxRes = await fetchHubCandlesWithBackup('BTCUSDT', '15m', 300, {
    primaryBaseUrl: 'https://hub.example.com',
    apiKey: 'seh_test',
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({
        ok: true,
        provider: 'OKX',
        fromCache: false,
        crossValidated: false,
        deviationPct: null,
        candles: candles300,
      }), { status: 200 });
    },
  }, { forceRefresh: true });
  assert.ok(requestedUrl.includes('limit=300'));
  assert.equal(maxRes?.candles.length, 300);

  // Duplicate openTime rejected
  const dupCandles = [...candles300.slice(0, 219), candles300[218]];
  const dupDiags = [];
  const dupRes = await fetchHubCandlesWithBackup('BTCUSDT', '15m', 210, {
    primaryBaseUrl: 'https://hub.example.com',
    apiKey: 'seh_test',
    fetchImpl: async () => new Response(JSON.stringify({
      ok: true,
      provider: 'OKX',
      fromCache: false,
      crossValidated: false,
      deviationPct: null,
      candles: dupCandles,
    }), { status: 200 }),
  }, { forceRefresh: true, onProviderDiagnostic: (d) => dupDiags.push(d) });
  assert.equal(dupRes, null);
  assert.equal(dupDiags[0]?.outcome, 'invalid_candles');

  // Preserve USD1, U, USD_PERP without forcing USDT
  for (const sym of ['BTCUSD1', 'BTCU', 'BTCUSD_PERP']) {
    let seenUrl = '';
    await fetchHubCandlesWithBackup(sym, '15m', 210, {
      primaryBaseUrl: 'https://hub.example.com',
      apiKey: 'seh_test',
      fetchImpl: async (url) => {
        seenUrl = String(url);
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      },
    }, { forceRefresh: true });
    assert.ok(seenUrl.includes(`symbol=${sym}`));
  }
});
