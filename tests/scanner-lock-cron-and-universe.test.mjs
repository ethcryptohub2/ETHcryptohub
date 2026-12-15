import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  acquireExecutionLock,
  renewExecutionLock,
  releaseExecutionLock,
} from '../lib/scanner-lock.ts';
import {
  classifyScannerUniverseBucket,
  isEligibleScannerCoin,
} from '../lib/scanner-coins.ts';

function createInMemoryLockQuery() {
  let row = null;
  const queryFn = async (sql, params = []) => {
    if (sql.includes('INSERT INTO public.app_settings')) {
      const payload = JSON.parse(params[1]);
      const now = Number(params[2]);
      const legacyCutoff = Number(params[3]);
      if (!row) {
        row = payload;
        return { rows: [{ value_json: row }] };
      }
      const isIdle = row.status !== 'RUNNING';
      const isLeaseExpired = row.leaseUntil != null && Number(row.leaseUntil) < now;
      const isLegacyExpired = row.leaseUntil == null && Number(row.lockedAt ?? 0) < legacyCutoff;
      if (isIdle || isLeaseExpired || isLegacyExpired) {
        row = payload;
        return { rows: [{ value_json: row }] };
      }
      return { rows: [] };
    }
    if (sql.includes('SELECT value_json FROM public.app_settings')) {
      return { rows: row ? [{ value_json: row }] : [] };
    }
    if (sql.includes('UPDATE public.app_settings') && sql.includes('heartbeatAt')) {
      const ownerId = params[1];
      const now = Number(params[2]);
      const leaseUntil = Number(params[3]);
      if (row && row.status === 'RUNNING' && row.ownerId === ownerId) {
        row = { ...row, heartbeatAt: now, leaseUntil, lockedAt: now };
        return { rows: [{ key: 'scanner_execution_lock' }] };
      }
      return { rows: [] };
    }
    if (sql.includes('UPDATE public.app_settings')) {
      const payload = JSON.parse(params[0]);
      const ownerId = params[2];
      if (row && (row.ownerId === ownerId || row.ownerId == null)) {
        row = payload;
        return { rows: [{ key: 'scanner_execution_lock' }] };
      }
      return { rows: [] };
    }
    return { rows: [] };
  };
  return { queryFn, getRow: () => row, setRow: (next) => { row = next; } };
}

test('execution lock blocks concurrent scan while lease is active and allows owner-scoped release', async () => {
  const store = createInMemoryLockQuery();
  const t0 = 1_700_000_000_000;

  const first = await acquireExecutionLock({ now: t0, ttlMs: 60_000, ownerId: 'owner-1', queryFn: store.queryFn });
  assert.equal(first.acquired, true);

  const concurrent = await acquireExecutionLock({ now: t0 + 5_000, ttlMs: 60_000, ownerId: 'owner-2', queryFn: store.queryFn });
  assert.equal(concurrent.acquired, false);

  const renewed = await renewExecutionLock('owner-1', { now: t0 + 10_000, ttlMs: 60_000, queryFn: store.queryFn });
  assert.equal(renewed, true);

  // Wrong owner cannot release active owner-1 lock
  const wrongRelease = await releaseExecutionLock('owner-2', { ok: false }, { now: t0 + 11_000, queryFn: store.queryFn });
  assert.equal(wrongRelease, false);
  assert.equal(store.getRow().status, 'RUNNING');

  const released = await releaseExecutionLock('owner-1', { ok: true }, { now: t0 + 12_000, queryFn: store.queryFn });
  assert.equal(released, true);
  assert.equal(store.getRow().status, 'IDLE');
});

test('execution lock recovers crashed/expired lease without letting stale owner clobber new owner', async () => {
  const store = createInMemoryLockQuery();
  const t0 = 1_700_000_000_000;

  await acquireExecutionLock({ now: t0, ttlMs: 60_000, ownerId: 'crashed-owner', queryFn: store.queryFn });

  // After TTL expires, new owner recovers the lock
  const recovered = await acquireExecutionLock({ now: t0 + 61_000, ttlMs: 60_000, ownerId: 'new-owner', queryFn: store.queryFn });
  assert.equal(recovered.acquired, true);
  assert.equal(store.getRow().ownerId, 'new-owner');

  // If crashed-owner wakes up late and runs finally, it must NOT release new-owner's lock
  const lateRelease = await releaseExecutionLock('crashed-owner', null, { now: t0 + 62_000, queryFn: store.queryFn });
  assert.equal(lateRelease, false);
  assert.equal(store.getRow().status, 'RUNNING');
  assert.equal(store.getRow().ownerId, 'new-owner');
});

test('multi-universe classification separates crypto perpetuals, COIN-M, TradFi, and delivery contracts', () => {
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSDT', quote_asset: 'USDT', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_USDM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSDC', quote_asset: 'USDC', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_USDM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSD1', quote_asset: 'USD1', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_USDM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSD_PERP', quote_asset: 'USD', contract_type: 'PERPETUAL', asset_class: 'CRYPTO' }),
    'CRYPTO_COINM_PERPETUAL',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'NVDAUSDT', quote_asset: 'USDT', contract_type: 'TRADIFI_PERPETUAL', asset_class: 'TRADFI_EQUITY' }),
    'TRADFI_FUTURES',
  );
  assert.equal(
    classifyScannerUniverseBucket({ symbol: 'BTCUSD_261225', quote_asset: 'USD', contract_type: 'CURRENT_QUARTER', asset_class: 'CRYPTO' }),
    'DELIVERY_FUTURES',
  );

  // Eligibility: crypto perpetuals enabled -> true; TradFi / delivery / disabled -> false
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSDC', base_asset: 'BTC', quote_asset: 'USDC', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), true);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSD_PERP', base_asset: 'BTC', quote_asset: 'USD', exchange: 'BINANCE_COINM',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), true);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCDOMUSDT', base_asset: 'BTCDOM', quote_asset: 'USDT', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: true, asset_class: 'TRADFI_INDEX',
  }), false);
  assert.equal(isEligibleScannerCoin({
    symbol: 'BTCUSD_261225', base_asset: 'BTC', quote_asset: 'USD', exchange: 'BINANCE_COINM',
    contract_type: 'CURRENT_QUARTER', trading_status: 'TRADING', is_enabled: true, asset_class: 'CRYPTO',
  }), false);
  assert.equal(isEligibleScannerCoin({
    symbol: 'ETHUSDT', base_asset: 'ETH', quote_asset: 'USDT', exchange: 'BINANCE',
    contract_type: 'PERPETUAL', trading_status: 'TRADING', is_enabled: false, asset_class: 'CRYPTO',
  }), false);
});

test('wrangler.jsonc configures cron trigger and worker.js exposes scheduled() without exposing internal cron route publicly', () => {
  const root = process.cwd();
  const wrangler = JSON.parse(fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8'));
  assert.ok(Array.isArray(wrangler.triggers?.crons) && wrangler.triggers.crons.length > 0);

  const workerSrc = fs.readFileSync(path.join(root, 'cloudflare/worker.js'), 'utf8');
  assert.match(workerSrc, /async scheduled\s*\(/);
  assert.match(workerSrc, /\/api\/internal\/scanner-cron/);
  assert.doesNotMatch(workerSrc, /\['\/api\/internal\/scanner-cron'/);
});
