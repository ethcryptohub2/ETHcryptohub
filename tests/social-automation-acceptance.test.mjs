import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import {
  publishSquarePost,
  uploadSquareImage,
  SquareApiError,
} from '../lib/social-automation/square-client.ts';
import { createSignalChartSvg, generateSignalChart } from '../lib/social-automation/charts/chart-generator.ts';
import { renderSquareTemplate } from '../lib/social-automation/templates.ts';
import { fetchSignalCandles } from '../lib/social-automation/chart-data.ts';
import { binanceRateLimiter } from '../lib/binance-rate-limit.ts';

const payload = {
  publicSignalId: 'SE-FIXTURE-NOT-LIVE',
  symbol: 'BTCUSDT',
  side: 'LONG',
  strategy: 'STANDARD',
  timeframe: '15m',
  entryPrice: 100,
  entryZoneLow: 99,
  entryZoneHigh: 101,
  tp1: 102,
  tp2: 104,
  tp3: 106,
  stopLoss: 98,
  generatedAt: '2026-12-01T00:45:00.000Z',
  expiresAt: '2026-12-01T01:00:00.000Z',
  eventTimestamp: '2026-12-01T00:45:00.000Z',
  fixtureLabel: 'TEST FIXTURE - NOT A LIVE SIGNAL',
  marketObservationOnly: true,
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

test('Square client publishes text and image using the pinned content shape', async () => {
  const previous = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/content\/add$/);
    requestBody = JSON.parse(init.body);
    assert.equal(new Headers(init.headers).get('X-Square-OpenAPI-Key'), 'test-key-not-secret');
    return jsonResponse({ code: '000000', data: { id: 123, shareLink: 'https://square.test/123' } });
  };
  try {
    const result = await publishSquarePost('test-key-not-secret', 'BTC setup #SmartExit $BTC', 'https://media.test/chart.png');
    assert.deepEqual(result, { postId: '123', publicUrl: 'https://square.test/123', unknownSubmissionOutcome: false });
    assert.equal(requestBody.contentType, 1);
    assert.deepEqual(requestBody.imageList, ['https://media.test/chart.png']);
  } finally {
    globalThis.fetch = previous;
  }
});

test('HTTP 504 publication response is quarantined as unknown', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 504 });
  try {
    assert.deepEqual(await publishSquarePost('mock-key', 'fixture only'), {
      postId: null, publicUrl: null, unknownSubmissionOutcome: true,
    });
  } finally {
    globalThis.fetch = previous;
  }
});

test('API auth and rate-limit errors remain explicit', async () => {
  const previous = globalThis.fetch;
  try {
    for (const [status, code] of [[401, '220004'], [429, '220009']]) {
      globalThis.fetch = async () => jsonResponse({ code, message: 'mock rejection' }, status);
      await assert.rejects(
        publishSquarePost('mock-key', 'fixture only'),
        (error) => error instanceof SquareApiError && error.status === status && error.code === code,
      );
    }
  } finally {
    globalThis.fetch = previous;
  }
});

test('media upload uses the returned ticket and reports completed image URL', async () => {
  const previous = globalThis.fetch;
  let call = 0;
  globalThis.fetch = async (url) => {
    call++;
    if (String(url).includes('/image/presignedUrl')) {
      return jsonResponse({ code: '000000', data: { presignedUrl: 'https://upload.test/signed', fileTicket: 'fixture-ticket' } });
    }
    if (String(url).startsWith('https://upload.test/')) return new Response('', { status: 200 });
    if (String(url).includes('/image/imageStatus')) {
      return jsonResponse({ code: '000000', data: { status: 1, imageUrl: 'https://media.test/fixture.png' } });
    }
    throw new Error('Unexpected mocked URL.');
  };
  try {
    const result = await uploadSquareImage('mock-key', 'fixture.png', Buffer.from('png-fixture'));
    assert.deepEqual(result, { uploadedUrl: 'https://media.test/fixture.png' });
    assert.equal(call, 3);
  } finally {
    globalThis.fetch = previous;
  }
});

test('media upload failure is surfaced without publishing the post', async () => {
  const previous = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (String(url).includes('/image/presignedUrl')) {
      return jsonResponse({ code: '000000', data: { presignedUrl: 'https://upload.test/signed', fileTicket: 'fixture-ticket' } });
    }
    return new Response('', { status: 503 });
  };
  try {
    await assert.rejects(
      uploadSquareImage('mock-key', 'fixture.png', Buffer.from('png-fixture')),
      (error) => error instanceof SquareApiError && error.code === 'MEDIA_UPLOAD_FAILED' && error.status === 503,
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = previous;
  }
});

test('chart export is a 1080 square PNG and rejects out-of-order or malformed candles', async () => {
  const candles = [
    { openTime: Date.parse('2026-12-01T00:00:00.000Z'), closeTime: Date.parse('2026-12-01T00:14:59.999Z'), open: 100, high: 102, low: 99, close: 101, volume: 12 },
    { openTime: Date.parse('2026-12-01T00:15:00.000Z'), closeTime: Date.parse('2026-12-01T00:29:59.999Z'), open: 101, high: 103, low: 100, close: 102, volume: 18 },
    { openTime: Date.parse('2026-12-01T00:30:00.000Z'), closeTime: Date.parse('2026-12-01T00:44:59.999Z'), open: 102, high: 104, low: 101, close: 103, volume: 9 },
  ];
  const image = await generateSignalChart(payload, candles);
  const metadata = await sharp(image).metadata();
  assert.equal(metadata.format, 'png');
  assert.equal(metadata.width, 1080);
  assert.equal(metadata.height, 1080);
  const achievedSvg = createSignalChartSvg({ ...payload, achievedTargets: ['TP1_HIT', 'TP3_HIT'] }, candles);
  assert.match(achievedSvg, /TP1 ✓/);
  assert.match(achievedSvg, /TP3 ✓/);
  assert.match(achievedSvg, /SNAPSHOT/);
  assert.match(achievedSvg, /ILLUSTRATIVE PROJECTION/);
  assert.match(achievedSvg, /Possible LONG/);
  assert.match(achievedSvg, /<path d="M [^"]+ C [^"]+" fill="none" stroke="#22c55e"/);
  assert.match(achievedSvg, /Signal TF: 15m · Candle TF: 15m/);
  for (const [label, value] of [['ENTRY', '100'], ['SL', '98'], ['TP1', '102'], ['TP2', '104'], ['TP3', '106']]) {
    assert.match(achievedSvg, new RegExp(`${label}[^<]*${value}`));
  }
  const shortSvg = createSignalChartSvg({
    ...payload, side: 'SHORT', stopLoss: 102, tp1: 98, tp2: 96, tp3: 94,
  }, candles);
  assert.match(shortSvg, /Possible SHORT/);
  const shortLabelY = Number(shortSvg.match(/<text x="[^"]+" y="([0-9.]+)"[^>]*>Possible SHORT<\/text>/)?.[1]);
  assert.ok(shortLabelY >= 170, 'SHORT annotation must clear the illustrative projection header.');
  assert.match(shortSvg, /<path d="M [^"]+ C [^"]+" fill="none" stroke="#ef4444"/);
  const mismatchedTimeframesSvg = createSignalChartSvg(
    { ...payload, timeframe: '1h' },
    candles,
    { candleTimeframe: '15m' },
  );
  assert.match(mismatchedTimeframesSvg, /Signal TF: 1h · Candle TF: 15m/);
  assert.match(createSignalChartSvg(payload, candles, { watermarkText: 'Fixture Owner' }), /Fixture Owner/);
  const exactLevelsSvg = createSignalChartSvg({
    ...payload,
    entryPrice: '100.12345678',
    stopLoss: '98.87654321',
    tp1: '102.00000001',
    tp2: '104.11111111',
    tp3: '106.22222222',
  }, candles);
  for (const exactLevel of ['ENTRY 100.12345678', 'SL 98.87654321', 'TP1 102.00000001', 'TP2 104.11111111', 'TP3 106.22222222']) {
    assert.ok(exactLevelsSvg.includes(exactLevel), `Expected exact persisted chart label ${exactLevel}.`);
  }
  await assert.rejects(generateSignalChart(payload, [candles[1], candles[0]]), /strictly ascending/);
  await assert.rejects(generateSignalChart(payload, [
    { ...candles[0], high: 90 },
    candles[1],
  ]), /OHLCV/);
  await assert.rejects(generateSignalChart({ ...payload, tp2: 99 }, candles), /levels are invalid/);
  await assert.rejects(generateSignalChart({ ...payload, tp3: null }, candles), /levels are invalid/);
});

test('candle fetch is bounded to the source event time and preserves OHLCV', async () => {
  let requested;
  const candles = await fetchSignalCandles('BTCUSDT', '15m', 80, 20, async (url) => {
    requested = new URL(url);
    return jsonResponse([
      [0, '100', '104', '98', '102', '11', 9],
      [10, '102', '106', '100', '104', '13', 19],
      [20, '104', '108', '102', '106', '17', 29],
    ]);
  });
  assert.equal(requested.searchParams.get('endTime'), '20');
  assert.equal(candles.length, 2);
  assert.equal(candles.provider, 'BINANCE');
  assert.deepEqual(candles[1], { openTime: 10, closeTime: 19, open: 102, high: 106, low: 100, close: 104, volume: 13 });
});

test('Square chart fallback respects Binance cooldown and uses Bybit market data', async () => {
  binanceRateLimiter.reset();
  const requestedHosts = [];
  const now = Date.now();
  const bybitCandles = [
    [String(now - 900_000), '100', '104', '98', '102', '11'],
    [String(now - 1_800_000), '102', '106', '100', '104', '13'],
  ];

  try {
    const candles = await fetchSignalCandles('ETHUSDT', '15m', 80, now, async (url) => {
      const host = new URL(url).hostname;
      requestedHosts.push(host);
      if (host === 'fapi.binance.com') {
        return new Response('rate limited', { status: 418, headers: { 'Retry-After': '60' } });
      }
      if (host === 'api.bybit.com') {
        return jsonResponse({ retCode: 0, result: { list: bybitCandles } });
      }
      throw new Error(`Unexpected market-data host: ${host}`);
    });

    assert.deepEqual(requestedHosts, ['fapi.binance.com', 'api.bybit.com']);
    assert.equal(candles.length, 2);
    assert.equal(binanceRateLimiter.getStatus().state, 'OPEN');
  } finally {
    binanceRateLimiter.reset();
  }
});

test('entry-ready templates identify setup status rather than claiming an exchange fill', () => {
  const text = renderSquareTemplate(payload, 'ENTRY_READY', ['#SmartExit'], true);
  assert.match(text, /Awaiting entry/);
  assert.match(text, /not an execution instruction or exchange-confirmed fill/);
  assert.match(text, /#SmartExit/);
  assert.match(text, /\$BTC/);
  assert.doesNotMatch(text, /realized trading profit/i);
});

test('entry-triggered and milestones are framed as public market observations only', () => {
  const entry = renderSquareTemplate(payload, 'ENTRY_TRIGGERED', [], true);
  const target = renderSquareTemplate(payload, 'TP1_HIT', [], true);
  assert.match(entry, /Market data observed price in the reference entry zone/);
  assert.match(entry, /does not confirm a customer trade or exchange fill/);
  assert.match(target, /Market-data milestone observation only/);
  assert.doesNotMatch(target, /Current:|realized trading profit/i);
});

test('migration defines transactional outbox, correct BIGINT identity, and worker-only access', async () => {
  const sql = await fs.readFile(new URL('../supabase/migrations/202612010001_binance_square_social_automation.sql', import.meta.url), 'utf8');
  assert.match(sql, /^\s*BEGIN;/);
  assert.match(sql, /COMMIT;\s*$/);
  assert.match(sql, /signal_id BIGINT NOT NULL REFERENCES public\.market_signals\(id\)/);
  assert.match(sql, /CREATE TRIGGER trg_enqueue_square_signal_event/);
  assert.match(sql, /CREATE TRIGGER trg_queue_square_signal_event/);
  assert.match(sql, /REVOKE ALL ON public\.square_settings[\s\S]+FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /'NEW_SIGNAL' THEN 'ENTRY_READY'/);
  assert.match(sql, /NEW\.event_timestamp < settings\.activation_timestamp/);
  assert.match(sql, /'SIGNAL_GENERATED' THEN 'ENTRY_READY'/);
  assert.match(sql, /'ENTRY_REACHED' THEN 'ENTRY_TRIGGERED'/);
  assert.match(sql, /'SIGNAL_EXPIRED' THEN 'SIGNAL_EXPIRED'/);
  assert.match(sql, /'TRAILING_ACTIVATED' THEN 'TRAILING_ACTIVATED'/);
  assert.match(sql, /'TRAILING_EXIT' THEN 'TRAILING_EXIT'/);
  assert.match(sql, /'ENTRY_INVALIDATED' THEN 'SIGNAL_CANCELLED'/);
  assert.match(sql, /'ENTRY_MISSED' THEN 'SIGNAL_CANCELLED'/);
  assert.match(sql, /'achievedTargets', COALESCE/);
  assert.match(sql, /COALESCE\(NEW\.metadata->>'priceSource',''\) <> 'BINANCE_USDM_KLINES_HIGH_LOW'/);
  assert.doesNotMatch(sql, /'eventPrice', NEW\.event_price/);
  assert.doesNotMatch(sql.slice(sql.indexOf('jsonb_build_object('), sql.indexOf('),\n    NEW.event_timestamp')), /actor_user_id|actual_entry_price|actual_exit_price|realized_pnl/);
  assert.match(sql, /'signalSnapshotSource', 'public\.market_signals'/);
  for (const key of ['entry_price', 'tp1', 'tp2', 'tp3', 'initial_stop']) {
    assert.match(sql, new RegExp(`signal\\.${key}::TEXT`));
  }
  assert.match(sql, /NEW\.signal_id::TEXT \|\| ':' \|\| mapped_event \|\| ':' \|\|[\s\S]+THEN NEW\.id::TEXT ELSE '1' END/);
  assert.match(sql, /"TRAILING_ACTIVATED":false/);
  assert.match(sql, /"TRAILING_EXIT":false/);
  const standardScanner = await fs.readFile(new URL('../lib/notifications.ts', import.meta.url), 'utf8');
  const highRiskScanner = await fs.readFile(new URL('../lib/high-risk-scalping.ts', import.meta.url), 'utf8');
  assert.match(standardScanner, /'NEW_SIGNAL'/);
  assert.match(highRiskScanner, /'SIGNAL_GENERATED'/);
});

test('follow-up migration forces RLS on Square tables and verifies privileged access', async () => {
  const migration = await fs.readFile(
    new URL('../supabase/migrations/20261201143000_square_force_row_level_security.sql', import.meta.url),
    'utf8',
  );
  const verification = await fs.readFile(
    new URL('../supabase/verification/20261201143000_square_force_row_level_security.sql', import.meta.url),
    'utf8',
  );
  assert.equal((migration.match(/FORCE ROW LEVEL SECURITY/g) ?? []).length, 10);
  assert.match(verification, /relforcerowsecurity/);
  assert.match(verification, /service_role_bypasses_rls/);
  assert.match(verification, /service_role_has_required_sequence_usage/);
  assert.match(verification, /browser_roles_have_no_table_grants/);
});

test('Square API errors do not retain arbitrary remote response text', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse({ code: 'not-a-safe-code', message: 'mock-secret-value' }, 401);
  try {
    await assert.rejects(
      publishSquarePost('mock-key', 'fixture only'),
      (error) => error instanceof SquareApiError
        && error.code === 'API_ERROR'
        && !error.message.includes('mock-secret-value'),
    );
  } finally {
    globalThis.fetch = previous;
  }
});

test('worker claim prevents concurrent duplicate processing and preserves per-signal order', async () => {
  const source = await fs.readFile(new URL('../lib/social-automation/queue-repository.ts', import.meta.url), 'utf8');
  assert.match(source, /FOR UPDATE SKIP LOCKED/);
  assert.match(source, /prior_event\.event_sequence < next_event\.event_sequence/);
  assert.match(source, /prior_queue\.status NOT IN \('PUBLISHED','DRY_RUN','FAILED','STALE','CANCELLED'\)/);
  const worker = await fs.readFile(new URL('../workers/square-publisher-worker.ts', import.meta.url), 'utf8');
  assert.match(worker, /persisted\.status !== 'ACTIVE'/);
  assert.match(worker, /persisted\.entry_status !== 'OPEN'/);
  assert.match(worker, /no longer awaiting entry/);
  assert.match(worker, /disabledUntilVerified\.has\(eventType\)/);
  assert.match(worker, /job\.payload\.signalSnapshotSource !== 'public\.market_signals'/);
  assert.match(worker, /markSubmissionStarted\(/);
  assert.match(worker, /submission_started_at=NOW\(\)/);
  assert.match(worker, /WHERE id=\$1 AND status='PROCESSING' AND lease_owner=/);
});

test('lease recovery retries only pre-submission crashes and quarantines ambiguous submissions', async () => {
  const source = await fs.readFile(new URL('../lib/social-automation/queue-repository.ts', import.meta.url), 'utf8');
  assert.match(source, /submission_started_at IS NULL THEN 'RETRY_SCHEDULED'/);
  assert.match(source, /ELSE 'UNKNOWN_SUBMISSION_OUTCOME' END/);
  assert.match(source, /submission_started_at=NULL,updated_at=NOW\(\)/);
});

test('queue and history status columns can persist the ambiguous submission outcome', async () => {
  const migration = await fs.readFile(
    new URL('../supabase/migrations/202612010001_binance_square_social_automation.sql', import.meta.url),
    'utf8',
  );
  const statusWidthMigration = await fs.readFile(
    new URL('../supabase/migrations/20261201150000_square_unknown_outcome_status_width.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /status VARCHAR\(32\) NOT NULL DEFAULT 'PENDING'/);
  assert.match(migration, /status VARCHAR\(32\) NOT NULL,\s+content_snapshot TEXT/);
  assert.match(statusWidthMigration, /square_post_queue\s+ALTER COLUMN status TYPE VARCHAR\(32\)/);
  assert.match(statusWidthMigration, /square_post_history\s+ALTER COLUMN status TYPE VARCHAR\(32\)/);
});

test('outbox maps persisted Standard and High-Risk market observations without execution details or backfill', async () => {
  const sql = await fs.readFile(new URL('../supabase/migrations/202612010001_binance_square_social_automation.sql', import.meta.url), 'utf8');
  for (const [source, target] of [
    ['NEW_SIGNAL', 'ENTRY_READY'],
    ['SIGNAL_GENERATED', 'ENTRY_READY'],
    ['ENTRY_REACHED', 'ENTRY_TRIGGERED'],
    ['TP1_HIT', 'TP1_HIT'],
    ['TP2_HIT', 'TP2_HIT'],
    ['TP3_HIT', 'TP3_HIT'],
    ['STOP_LOSS_HIT', 'SL_HIT'],
    ['SIGNAL_EXPIRED', 'SIGNAL_EXPIRED'],
    ['SIGNAL_INVALIDATED', 'SIGNAL_CANCELLED'],
    ['ENTRY_INVALIDATED', 'SIGNAL_CANCELLED'],
    ['ENTRY_MISSED', 'SIGNAL_CANCELLED'],
  ]) {
    assert.match(sql, new RegExp(`WHEN '${source}' THEN '${target}'`));
  }
  assert.match(sql, /'strategy', signal\.scanner_type/);
  assert.match(sql, /NEW\.event_timestamp < settings\.activation_timestamp/);
  assert.match(sql, /AFTER INSERT ON public\.signal_events/);
  assert.doesNotMatch(sql, /INSERT INTO public\.square_signal_events[\s\S]{0,100}SELECT \* FROM public\.signal_events/);
});

test('quota uses locked atomic reservations and finalizes on the reservation date', async () => {
  const source = await fs.readFile(new URL('../lib/social-automation/quota.ts', import.meta.url), 'utf8');
  assert.match(source, /BEGIN/);
  assert.match(source, /FOR UPDATE/);
  assert.match(source, /posts_reserved \+ row\.posts_published \+ row\.posts_unknown/);
  assert.match(source, /reserve_final_outcomes/);
  assert.match(source, /quotaDate/);
  assert.doesNotMatch(source, /CURRENT_DATE/);
  assert.match(source, /COMMIT/);
});

test('worker fails closed on emergency stop and quarantines uncertain post submissions', async () => {
  const source = await fs.readFile(new URL('../workers/square-publisher-worker.ts', import.meta.url), 'utf8');
  assert.match(source, /config\.emergency_stop/);
  assert.match(source, /settings\.emergency_stop=false/);
  assert.match(source, /settings\.publishing_mode=\$3/);
  assert.match(source, /settings\.master_auto_trigger=true/);
  assert.match(source, /status='UNKNOWN_SUBMISSION_OUTCOME'/);
  assert.match(source, /postSubmissionStarted/);
  assert.match(source, /postRequestResolved/);
  assert.match(source, /recordNotification\('QUOTA_EXHAUSTED'/);
  assert.match(source, /recordNotification\('PUBLISH_SUCCEEDED'/);
  assert.match(source, /recordNotification\('PUBLISH_FAILED'/);
});

test('Admin handlers guard authorization and writes with CSRF', async () => {
  const source = await fs.readFile(new URL('../app/api/admin/square/settings/route.ts', import.meta.url), 'utf8');
  assert.match(source, /requireAdmin\(\)/);
  assert.match(source, /validCsrf\(request\)/);
  const preview = await fs.readFile(new URL('../app/api/admin/square/preview/route.ts', import.meta.url), 'utf8');
  assert.match(preview, /requireAdmin\(\)/);
  assert.match(preview, /previewOnly: true/);
  assert.match(preview, /publicPostCreated: false/);
  const credentials = await fs.readFile(new URL('../app/api/admin/square/credentials/route.ts', import.meta.url), 'utf8');
  assert.match(credentials, /requireAdmin\(\)/);
  assert.match(credentials, /encryptSquareCredential\(parsed\.data\.apiKey\)/);
  assert.match(credentials, /maskedKey: masked/);
  assert.match(credentials, /export async function DELETE/);
  assert.match(credentials, /validCsrf\(request\)/);
  assert.doesNotMatch(credentials, /apiKey:\s*parsed\.data\.apiKey/);
  const settings = await fs.readFile(new URL('../app/api/admin/square/settings/route.ts', import.meta.url), 'utf8');
  assert.match(settings, /customHashtagsEnabled: z\.boolean\(\)/);
  assert.match(settings, /watermarkText: z\.string\(\)\.trim\(\)\.min\(1\)\.max\(64\)/);
  assert.match(settings, /publishingSchedule: z\.object/);
  assert.match(settings, /Unsupported template token/);
  assert.match(settings, /publishing_schedule=EXCLUDED\.publishing_schedule, templates=EXCLUDED\.templates/);
  const health = await fs.readFile(new URL('../app/api/admin/square/health/route.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(health, /duplicatePostsPrevented:\s*0/);
  const worker = await fs.readFile(new URL('../workers/square-publisher-worker.ts', import.meta.url), 'utf8');
  assert.match(worker, /config\.custom_hashtags_enabled \? config\.custom_hashtags/);
  assert.match(worker, /nextSquarePublishingWindow\(config\.publishing_schedule\)/);
  const templates = await fs.readFile(new URL('../lib/social-automation/templates.ts', import.meta.url), 'utf8');
  assert.match(templates, /settings\.strategyHashtags\?\.\[payload\.strategy\]/);
  assert.match(templates, /settings\.eventHashtags\?\.\[eventType\]/);
});

test('history filters validate inclusive date ranges and export every matching row', async () => {
  const history = await fs.readFile(new URL('../app/api/admin/square/history/route.ts', import.meta.url), 'utf8');
  const exportRoute = await fs.readFile(new URL('../app/api/admin/square/export/route.ts', import.meta.url), 'utf8');
  assert.match(history, /requireAdmin\(\)/);
  assert.match(history, /from: isoDate\.optional\(\)/);
  assert.match(history, /h\.created_at < \(\$\$\{i\}::DATE \+ INTERVAL '1 day'\)/);
  assert.match(history, /LIMIT \$\$\{values\.length\+1\} OFFSET/);
  assert.match(exportRoute, /requireAdmin\(\)/);
  assert.match(exportRoute, /h\.created_at < \(\$\$\{i\}::DATE \+ INTERVAL '1 day'\)/);
  assert.doesNotMatch(exportRoute, /\bLIMIT\b/);
});
