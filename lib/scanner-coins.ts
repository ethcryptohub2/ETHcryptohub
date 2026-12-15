import * as db from './db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import type { PoolClient } from 'pg';
import { TABLE_PAGE_SIZE } from './pagination';
import {
  fetchBinanceUsdtPerpetuals,
  type BinanceContractMetadata,
} from '../smartexit/apps/api/src/services/binance-futures-markets';
import type { MarketScannerCandidate } from '../smartexit/apps/api/src/services/market-scanner';
import { describeScannerCandidateProvenance } from './scanner-provenance';
import { installSystemDiagnosticPersistence } from './system-diagnostics-store';
import type { ScannerCoverage, ScannerInstrument, ScannerRank } from './scanner-universe';
import watchlist from '../deploy/market-worker/soak-watchlist.json' with { type: 'json' };

const EXCHANGE = 'BINANCE';
const ALLOWED_EXCHANGES = new Set(['BINANCE', 'BINANCE_COINM']);
const CONTRACT = 'PERPETUAL';
const SUPPORTED_USDM_QUOTES = new Set(['USDT', 'USDC', 'USD1', 'U']);

export type ScannerUniverseBucket =
  | 'CRYPTO_USDM_PERPETUAL'
  | 'CRYPTO_COINM_PERPETUAL'
  | 'TRADFI_FUTURES'
  | 'DELIVERY_FUTURES'
  | 'UNSUPPORTED';

export function classifyScannerUniverseBucket(coin: {
  symbol: string;
  quote_asset: string;
  contract_type: string;
  asset_class?: string | null;
}): ScannerUniverseBucket {
  const assetClass = (coin.asset_class ?? '').toUpperCase();
  const contractType = coin.contract_type.toUpperCase();
  const quoteAsset = coin.quote_asset.toUpperCase();
  const symbol = coin.symbol.toUpperCase();

  if (assetClass.startsWith('TRADFI_') || contractType === 'TRADIFI_PERPETUAL') {
    return 'TRADFI_FUTURES';
  }
  if (contractType === 'CURRENT_QUARTER' || contractType === 'NEXT_QUARTER') {
    return 'DELIVERY_FUTURES';
  }
  if (contractType === CONTRACT) {
    if (SUPPORTED_USDM_QUOTES.has(quoteAsset) && symbol.endsWith(quoteAsset)) {
      return 'CRYPTO_USDM_PERPETUAL';
    }
    if ((quoteAsset === 'USD' && symbol.endsWith('USD_PERP')) || quoteAsset === 'BTC') {
      return 'CRYPTO_COINM_PERPETUAL';
    }
  }
  return 'UNSUPPORTED';
}

export function isCompleteExchangeInfoReplacement(discovered: number, existingRows: number): boolean {
  if (!Number.isInteger(discovered) || discovered < 400) return false;
  if (existingRows >= 200 && discovered < Math.floor(existingRows * 0.9)) return false;
  return true;
}

export class ScannerSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScannerSyncError';
  }
}

export interface ScannerCoin {
  id: string;
  symbol: string;
  base_asset: string;
  quote_asset: string;
  exchange: string;
  contract_type: string;
  trading_status: string;
  is_enabled: boolean;
  is_admin_disabled: boolean;
  disable_reason: string | null;
  first_listed_at: string | null;
  last_synced_at: string;
  updated_at: string;
}

export function isEligibleScannerCoin(coin: Pick<ScannerCoin,
  'symbol' | 'base_asset' | 'quote_asset' | 'exchange' | 'contract_type' | 'trading_status' | 'is_enabled'
> & { asset_class?: string | null }): boolean {
  const bucket = classifyScannerUniverseBucket(coin);
  return coin.exchange === 'BINANCE' && coin.quote_asset === 'USDT' && coin.contract_type === 'PERPETUAL' &&
    bucket === 'CRYPTO_USDM_PERPETUAL' &&
    coin.trading_status === 'TRADING' &&
    coin.is_enabled &&
    /^[\p{L}\p{N}]{2,30}$/u.test(coin.symbol) && /^[\p{L}\p{N}]{1,20}$/u.test(coin.base_asset) &&
    coin.symbol.length >= 5;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Unknown synchronization error.';
  return message.replace(/[\r\n]/g, ' ').slice(0, 400);
}

export async function syncBinanceScannerUniverse(
  adminUserId: number | null,
  request: typeof fetch = globalThis.fetch,
) {
  let contracts: BinanceContractMetadata[];
  installSystemDiagnosticPersistence();
  try {
    contracts = await fetchBinanceUsdtPerpetuals(request);
  } catch (error) {
    const message = safeErrorMessage(error);
    console.error('Binance scanner contract discovery failed:', message);
    await query(
      `INSERT INTO public.scanner_sync_state
        (singleton, last_attempt_at, exchange_status, last_error, updated_at)
       VALUES (TRUE, NOW(), 'ERROR', $1, NOW())
       ON CONFLICT (singleton) DO UPDATE SET
         last_attempt_at = NOW(), exchange_status = 'ERROR',
         last_error = EXCLUDED.last_error, updated_at = NOW()`,
      [message],
    );
    await query(
      `INSERT INTO public.scanner_coin_audit_log
        (action, admin_user_id, reason, new_state)
       VALUES ('SYNC_FAILED', $1, $2, jsonb_build_object('exchange', 'BINANCE'))`,
      [adminUserId, message],
    );
    throw new ScannerSyncError(message);
  }
  if (!contracts.some((contract) => contract.status === 'TRADING')) {
    const message = 'Binance returned no eligible USDT perpetual contracts; existing scanner settings were left unchanged.';
    console.error(message);
    await query(
      `INSERT INTO public.scanner_sync_state
        (singleton, last_attempt_at, exchange_status, last_error, updated_at)
       VALUES (TRUE, NOW(), 'ERROR', $1, NOW())
       ON CONFLICT (singleton) DO UPDATE SET
         last_attempt_at = NOW(), exchange_status = 'ERROR',
         last_error = EXCLUDED.last_error, updated_at = NOW()`,
      [message],
    );
    await query(
      `INSERT INTO public.scanner_coin_audit_log
        (action, admin_user_id, reason, new_state)
       VALUES ('SYNC_FAILED', $1, $2, jsonb_build_object('exchange', 'BINANCE'))`,
      [adminUserId, message],
    );
    throw new ScannerSyncError(message);
  }

  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('scanner_coin_universe_sync'))");
    const currentResult = await client.query<ScannerCoin>(
      `SELECT id::text, symbol, base_asset, quote_asset, exchange, contract_type,
              trading_status, is_enabled, is_admin_disabled, disable_reason,
              first_listed_at, last_synced_at, updated_at
         FROM public.scanner_coin_configs
        WHERE exchange = 'BINANCE' AND quote_asset = 'USDT' AND contract_type = 'PERPETUAL'
        FOR UPDATE`,
    );
    if (!isCompleteExchangeInfoReplacement(contracts.length, currentResult.rows.length)) {
      throw new ScannerSyncError('Binance exchange information was incomplete; existing scanner settings were left unchanged.');
    }
    const currentBySymbol = new Map(currentResult.rows.map((coin) => [coin.symbol, coin]));
    const contractPayload = contracts.map((contract) => ({
      symbol: contract.symbol,
      base_asset: contract.baseAsset,
      quote_asset: contract.quoteAsset,
      status: contract.status,
      onboard_date: contract.onboardDate,
    }));
    const upsertResult = await client.query<{ symbol: string }>(
      `INSERT INTO public.scanner_coin_configs
        (symbol, base_asset, quote_asset, exchange, contract_type, trading_status,
         is_enabled, is_admin_disabled, disable_reason, first_listed_at, last_synced_at, updated_at)
      SELECT symbol, base_asset, quote_asset, 'BINANCE', 'PERPETUAL', status,
             status = 'TRADING', FALSE, CASE WHEN status = 'TRADING' THEN NULL ELSE status END,
             CASE WHEN onboard_date IS NULL THEN NULL ELSE to_timestamp(onboard_date / 1000.0) END,
             NOW(), NOW()
        FROM jsonb_to_recordset($1::jsonb) AS contract(
          symbol TEXT, base_asset TEXT, quote_asset TEXT, status TEXT, onboard_date BIGINT
        )
      ON CONFLICT (exchange, symbol) DO UPDATE SET
        base_asset = EXCLUDED.base_asset,
        quote_asset = EXCLUDED.quote_asset,
        contract_type = EXCLUDED.contract_type,
        trading_status = EXCLUDED.trading_status,
        is_enabled = CASE
          WHEN EXCLUDED.trading_status = 'TRADING'
            THEN NOT public.scanner_coin_configs.is_admin_disabled
          ELSE FALSE
        END,
        disable_reason = CASE
          WHEN public.scanner_coin_configs.is_admin_disabled
            THEN COALESCE(public.scanner_coin_configs.disable_reason, 'ADMIN_DISABLED')
          WHEN EXCLUDED.trading_status <> 'TRADING'
            THEN EXCLUDED.trading_status
          ELSE NULL
        END,
        first_listed_at = COALESCE(public.scanner_coin_configs.first_listed_at, EXCLUDED.first_listed_at),
        last_synced_at = NOW(),
        updated_at = NOW()
      RETURNING symbol`,
      [JSON.stringify(contractPayload)],
    );
    const allSymbols = contracts.map((contract) => contract.symbol);
    const inactiveStatuses = contracts.filter((contract) => contract.status !== 'TRADING');
    await client.query(
      `UPDATE public.scanner_coin_configs
          SET trading_status = 'NOT_LISTED',
              is_enabled = FALSE,
              disable_reason = CASE WHEN is_admin_disabled
                THEN COALESCE(disable_reason, 'ADMIN_DISABLED') ELSE 'NOT_LISTED' END,
              last_synced_at = NOW(),
              updated_at = NOW()
        WHERE exchange = 'BINANCE' AND quote_asset = 'USDT' AND contract_type = 'PERPETUAL'
          AND NOT (symbol = ANY($1::text[]))`,
      [allSymbols],
    );
    const inactiveSymbols = [
      ...inactiveStatuses.map((contract) => contract.symbol),
      ...currentResult.rows.filter((coin) => !allSymbols.includes(coin.symbol)).map((coin) => coin.symbol),
    ];
    if (inactiveSymbols.length > 0) {
      await client.query(
        `UPDATE public.market_signals
            SET status = 'ENTRY_INVALIDATED'
          WHERE symbol = ANY($1::text[])
            AND status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')`,
        [inactiveSymbols],
      );
    }

    const newSymbols = contracts.filter((contract) => !currentBySymbol.has(contract.symbol));
    const statusChanges = contracts.filter((contract) => {
      const current = currentBySymbol.get(contract.symbol);
      return current && current.trading_status !== contract.status;
    });
    const missingSymbols = currentResult.rows.filter((coin) => !allSymbols.includes(coin.symbol));
    const changedMetadata = contracts.filter((contract) => {
      const current = currentBySymbol.get(contract.symbol);
      return current && (
        current.base_asset !== contract.baseAsset ||
        current.quote_asset !== contract.quoteAsset ||
        current.contract_type !== contract.contractType
      );
    });
    const syncAuditRows = [
      ...newSymbols.map((contract) => ({
        action: 'AUTO_ADDED',
        symbol: contract.symbol,
        previous: null,
        next: { baseAsset: contract.baseAsset, quoteAsset: contract.quoteAsset, status: contract.status },
        reason: 'Discovered as an eligible Binance USDⓈ-M USDT perpetual contract.',
      })),
      ...statusChanges.map((contract) => ({
        action: 'EXCHANGE_STATUS_CHANGED',
        symbol: contract.symbol,
        previous: { status: currentBySymbol.get(contract.symbol)?.trading_status },
        next: { status: contract.status },
        reason: 'Contract status synchronized from Binance exchange information.',
      })),
      ...missingSymbols.map((coin) => ({
        action: 'EXCHANGE_STATUS_CHANGED',
        symbol: coin.symbol,
        previous: { status: coin.trading_status },
        next: { status: 'NOT_LISTED' },
        reason: 'Contract was absent from Binance exchange information.',
      })),
      ...changedMetadata.map((contract) => ({
        action: 'CONTRACT_METADATA_UPDATED',
        symbol: contract.symbol,
        previous: {
          baseAsset: currentBySymbol.get(contract.symbol)?.base_asset,
          quoteAsset: currentBySymbol.get(contract.symbol)?.quote_asset,
          contractType: currentBySymbol.get(contract.symbol)?.contract_type,
        },
        next: { baseAsset: contract.baseAsset, quoteAsset: contract.quoteAsset, contractType: contract.contractType },
        reason: 'Contract metadata synchronized from Binance.',
      })),
    ];
    if (syncAuditRows.length > 0) {
      await client.query(
        `INSERT INTO public.scanner_coin_audit_log
          (action, symbol, admin_user_id, previous_state, new_state, reason)
         SELECT action, symbol, $2::BIGINT, previous_state, new_state, reason
           FROM jsonb_to_recordset($1::jsonb) AS event(
             action TEXT, symbol TEXT, previous_state JSONB, new_state JSONB, reason TEXT
           )`,
        [JSON.stringify(syncAuditRows.map((entry) => ({
          action: entry.action,
          symbol: entry.symbol,
          previous_state: entry.previous,
          new_state: entry.next,
          reason: entry.reason,
        }))), adminUserId],
      );
    }
    const inactiveCount = new Set([
      ...inactiveStatuses.map((contract) => contract.symbol),
      ...currentResult.rows.filter((coin) => !allSymbols.includes(coin.symbol)).map((coin) => coin.symbol),
    ]).size;
    const updatedCount = changedMetadata.length + statusChanges.length + missingSymbols.length;
    await client.query(
      `INSERT INTO public.scanner_sync_state
        (singleton, last_attempt_at, last_success_at, discovered_count,
         newly_added_count, updated_count, inactive_count, exchange_status, last_error, updated_at)
       VALUES (TRUE, NOW(), NOW(), $1, $2, $3, $4, 'OK', NULL, NOW())
       ON CONFLICT (singleton) DO UPDATE SET
         last_attempt_at = NOW(), last_success_at = NOW(),
         discovered_count = EXCLUDED.discovered_count,
         newly_added_count = EXCLUDED.newly_added_count,
         updated_count = EXCLUDED.updated_count,
         inactive_count = EXCLUDED.inactive_count,
         exchange_status = 'OK', last_error = NULL, updated_at = NOW()`,
      [contracts.length, newSymbols.length, updatedCount, inactiveCount],
    );
    await client.query(
      `INSERT INTO public.scanner_coin_audit_log (action, admin_user_id, reason, new_state)
       VALUES ('SYNC_COMPLETED', $1, 'Binance Futures contract universe synchronized.',
         jsonb_build_object(
           'discovered', $2::integer,
           'added', $3::integer,
           'updated', $4::integer,
           'inactive', $5::integer
         ))`,
      [adminUserId, contracts.length, newSymbols.length, updatedCount, inactiveCount],
    );
    await client.query('COMMIT');
    return {
      discovered: contracts.length,
      added: newSymbols.length,
      updated: updatedCount,
      inactive: inactiveCount,
      updatedRows: upsertResult.rowCount ?? 0,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    const message = safeErrorMessage(error);
    console.error('Binance scanner universe synchronization failed:', message);
    try {
      await client.query(
        `INSERT INTO public.scanner_sync_state
          (singleton, last_attempt_at, exchange_status, last_error, updated_at)
         VALUES (TRUE, NOW(), 'ERROR', $1, NOW())
         ON CONFLICT (singleton) DO UPDATE SET
           last_attempt_at = NOW(), exchange_status = 'ERROR',
           last_error = EXCLUDED.last_error, updated_at = NOW()`,
        [message],
      );
      await client.query(
        `INSERT INTO public.scanner_coin_audit_log
          (action, admin_user_id, reason, new_state)
         VALUES ('SYNC_FAILED', $1, $2, jsonb_build_object('exchange', 'BINANCE'))`,
        [adminUserId, message],
      );
    } catch (recordError) {
      console.error('Scanner sync failure could not be recorded:', safeErrorMessage(recordError));
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function getScannerCoinUniverse(): Promise<ScannerCoin[]> {
  const result = await query<ScannerCoin>(
    `SELECT id::text, symbol, base_asset, quote_asset, exchange, contract_type,
            trading_status, is_enabled, is_admin_disabled, disable_reason,
            first_listed_at, last_synced_at, updated_at
       FROM public.scanner_coin_configs
      ORDER BY symbol
      LIMIT 2000`,
  );
  return result.rows;
}

export async function getEnabledScannerSymbols(queryDb = query): Promise<string[]> {
  const coins = await queryDb<ScannerCoin & { asset_class?: string | null }>(
    `SELECT c.id::text, c.symbol, c.base_asset, c.quote_asset, c.exchange, c.contract_type,
            c.trading_status, c.is_enabled, c.is_admin_disabled, c.disable_reason,
            c.first_listed_at, c.last_synced_at, c.updated_at, u.asset_class
       FROM public.scanner_coin_configs c
       LEFT JOIN public.futures_universe_contracts u ON u.symbol = c.symbol
      WHERE c.exchange = 'BINANCE' AND c.quote_asset = 'USDT'
        AND c.contract_type = 'PERPETUAL'
        AND c.trading_status = 'TRADING'
        AND c.is_enabled = TRUE
        AND COALESCE(u.asset_class, 'CRYPTO') NOT LIKE 'TRADFI_%'
      ORDER BY c.symbol`,
  );
  return deduplicateCanonicalScannerCoins(coins.rows).eligible.map((coin) => coin.symbol);
}

export function buildUnderlyingCoinKey(baseAsset: string, symbol?: string): string {
  const cleanedBase = baseAsset.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleanedBase) return cleanedBase;
  const raw = (symbol ?? '').trim().toUpperCase().replace(/[-_.]?PERP$/, '').replace(/:USDT$/, '').replace(/[^A-Z0-9]/g, '');
  if (raw.length > 4 && (raw.endsWith('USDT') || raw.endsWith('USDC') || raw.endsWith('USD1'))) {
    return raw.slice(0, -4);
  }
  if (raw.length > 3 && raw.endsWith('USD')) {
    return raw.slice(0, -3);
  }
  return raw;
}

export function deduplicateCanonicalScannerCoins<
  T extends Pick<ScannerCoin, 'symbol' | 'base_asset' | 'quote_asset' | 'exchange' | 'contract_type' | 'trading_status' | 'is_enabled'> & { asset_class?: string | null },
>(coins: readonly T[]): {
  eligible: T[];
  excludedNonUsdt: T[];
  duplicatesRemoved: T[];
} {
  const eligible: T[] = [];
  const excludedNonUsdt: T[] = [];
  const duplicatesRemoved: T[] = [];
  const seenKeys = new Set<string>();
  for (const coin of coins) {
    if (!isEligibleScannerCoin(coin)) {
      excludedNonUsdt.push(coin);
      continue;
    }
    const key = buildUnderlyingCoinKey(coin.base_asset, coin.symbol);
    if (!key || seenKeys.has(key)) {
      duplicatesRemoved.push(coin);
      continue;
    }
    seenKeys.add(key);
    eligible.push(coin);
  }
  return { eligible, excludedNonUsdt, duplicatesRemoved };
}

export function isFailoverEligibleScannerCoin(coin: Pick<ScannerCoin,
  'symbol' | 'base_asset' | 'quote_asset' | 'exchange' | 'contract_type' | 'trading_status' | 'is_enabled'
> & { asset_class?: string | null }): boolean {
  return coin.exchange === 'BINANCE' &&
    coin.quote_asset === 'USDT' &&
    coin.contract_type === 'PERPETUAL' &&
    coin.trading_status === 'TRADING' &&
    coin.is_enabled &&
    classifyScannerUniverseBucket(coin) === 'CRYPTO_USDM_PERPETUAL' &&
    isEligibleScannerCoin(coin);
}

export async function getEnabledFailoverScannerSymbols(queryDb = query): Promise<string[]> {
  const coins = await queryDb<ScannerCoin & { asset_class?: string | null }>(
    `SELECT c.id::text, c.symbol, c.base_asset, c.quote_asset, c.exchange, c.contract_type,
            c.trading_status, c.is_enabled, c.is_admin_disabled, c.disable_reason,
            c.first_listed_at, c.last_synced_at, c.updated_at, u.asset_class
       FROM public.scanner_coin_configs c
       LEFT JOIN public.futures_universe_contracts u ON u.symbol = c.symbol
      WHERE c.exchange = 'BINANCE'
        AND c.quote_asset = 'USDT'
        AND c.contract_type = 'PERPETUAL'
        AND c.trading_status = 'TRADING'
        AND c.is_enabled = TRUE
        AND COALESCE(u.asset_class, 'CRYPTO') NOT LIKE 'TRADFI_%'
      ORDER BY c.symbol`,
  );
  return deduplicateCanonicalScannerCoins(coins.rows).eligible.map((coin) => coin.symbol);
}

export async function getDurableCatalogFreshness(
  maxAgeMs = 15 * 60_000,
  now = Date.now(),
  queryDb = query,
): Promise<{
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  ageMs: number | null;
  isStale: boolean;
  exchangeStatus: string;
}> {
  const result = await queryDb<{
    last_success_at: string | null;
    last_attempt_at: string | null;
    exchange_status: string | null;
  }>(
    `SELECT last_success_at, last_attempt_at, exchange_status
       FROM public.scanner_sync_state
      WHERE singleton = TRUE
      LIMIT 1`,
  );
  const row = result.rows[0];
  const lastSuccessAt = row?.last_success_at ?? null;
  const lastAttemptAt = row?.last_attempt_at ?? null;
  const parsedSuccess = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;
  const ageMs = Number.isFinite(parsedSuccess) ? Math.max(0, now - parsedSuccess) : null;
  return {
    lastSuccessAt,
    lastAttemptAt,
    ageMs,
    isStale: ageMs === null || ageMs >= maxAgeMs,
    exchangeStatus: row?.exchange_status ?? 'UNKNOWN',
  };
}

export async function getScannerSyncState() {
  const result = await query(
    `SELECT last_attempt_at, last_success_at, discovered_count, newly_added_count,
            updated_count, inactive_count, exchange_status, last_error
       FROM public.scanner_sync_state WHERE singleton = TRUE`,
  );
  return result.rows[0] ?? null;
}

export async function getScannerAuditLog(page = 1) {
  const count = await query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM public.scanner_coin_audit_log',
  );
  const total = Number(count.rows[0]?.count ?? 0);
  const lastPage = Math.max(1, Math.ceil(total / TABLE_PAGE_SIZE));
  const currentPage = Math.min(page, lastPage);
  const entries = await query(
    `SELECT id, action, symbol, admin_user_id, previous_state, new_state, reason, created_at
       FROM public.scanner_coin_audit_log
      ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
    [TABLE_PAGE_SIZE, (currentPage - 1) * TABLE_PAGE_SIZE],
  );
  return { entries: entries.rows, total, page: currentPage };
}

export async function consumeScannerAdminRateLimit(
  userId: number,
  action: 'read' | 'write' | 'sync',
) {
  const limit = action === 'read' ? 120 : action === 'write' ? 30 : 2;
  const result = await query<{ allowed: boolean }>(
    `INSERT INTO public.scanner_admin_rate_limits (user_id, action, window_started_at, request_count)
     VALUES ($1, $2, date_trunc('minute', NOW()), 1)
     ON CONFLICT (user_id, action, window_started_at) DO UPDATE
       SET request_count = public.scanner_admin_rate_limits.request_count + 1
       WHERE public.scanner_admin_rate_limits.request_count < $3
     RETURNING TRUE AS allowed`,
    [userId, action, limit],
  );
  if (!result.rows[0]?.allowed) throw new Error('Too many scanner management requests. Wait a minute and retry.');
}

export async function changeScannerCoins(input: {
  adminUserId: number;
  action: 'enable' | 'disable';
  symbols: string[] | null;
  reason: string | null;
}) {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const enabled = input.action === 'enable';
    const symbols = input.symbols;
    const targetResult = await client.query<ScannerCoin>(
      `SELECT id::text, symbol, base_asset, quote_asset, exchange, contract_type,
              trading_status, is_enabled, is_admin_disabled, disable_reason,
              first_listed_at, last_synced_at, updated_at
         FROM public.scanner_coin_configs
        WHERE exchange = 'BINANCE' AND quote_asset = 'USDT' AND contract_type = 'PERPETUAL'
          AND ($1::text[] IS NULL OR symbol = ANY($1::text[]))
          AND ($2::boolean = FALSE OR trading_status = 'TRADING')
          AND (is_enabled <> $3 OR is_admin_disabled <> $4)
        FOR UPDATE`,
      [symbols, enabled, enabled, !enabled],
    );
    if (targetResult.rows.length > 0) {
      await client.query(
        `UPDATE public.scanner_coin_configs
            SET is_enabled = $2, is_admin_disabled = $3,
                disable_reason = $4, updated_at = NOW()
          WHERE id = ANY($1::bigint[])`,
        [
          targetResult.rows.map((coin) => coin.id),
          enabled,
          !enabled,
          enabled ? null : (input.reason ?? 'ADMIN_DISABLED'),
        ],
      );
      const bulkAction = symbols === null || (symbols?.length ?? 0) > 1;
      const auditAction = bulkAction
        ? enabled ? 'BULK_ENABLED' : 'BULK_DISABLED'
        : enabled ? 'ADMIN_ENABLED' : 'ADMIN_DISABLED';
      const auditPayload = targetResult.rows.map((coin) => ({
        symbol: coin.symbol,
        previous_enabled: coin.is_enabled,
        previous_admin_disabled: coin.is_admin_disabled,
      }));
      await client.query(
        `INSERT INTO public.scanner_coin_audit_log
          (action, symbol, admin_user_id, previous_state, new_state, reason)
         SELECT $1, symbol, $2,
                jsonb_build_object('enabled', previous_enabled, 'adminDisabled', previous_admin_disabled),
                jsonb_build_object('enabled', $3::boolean, 'adminDisabled', $4::boolean), $5
           FROM jsonb_to_recordset($6::jsonb) AS coin(
             symbol TEXT, previous_enabled BOOLEAN, previous_admin_disabled BOOLEAN
           )`,
        [
          auditAction,
          input.adminUserId,
          enabled,
          !enabled,
          input.reason ?? (enabled ? null : 'ADMIN_DISABLED'),
          JSON.stringify(auditPayload),
        ],
      );
    }
    if (!enabled && targetResult.rows.length > 0) {
      await client.query(
        `UPDATE public.market_signals
            SET status = 'ENTRY_INVALIDATED'
          WHERE symbol = ANY($1::text[])
            AND status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')`,
        [targetResult.rows.map((coin) => coin.symbol)],
      );
    }
    await client.query('COMMIT');
    return { changed: targetResult.rowCount ?? 0 };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function saveScannerCandidates(candidates: MarketScannerCandidate[]) {
  if (candidates.length === 0) return;
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await upsertScannerCandidates(client, candidates);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function upsertScannerCandidates(client: PoolClient, candidates: MarketScannerCandidate[]) {
  if (candidates.length === 0) return;
  const symbols: string[] = [];
  const timeframes: string[] = [];
  const payloads: string[] = [];
  for (const candidate of candidates) {
    const provenance = describeScannerCandidateProvenance(candidate.dataProvider);
    candidate.dataProvider = provenance.marketDataProvider;
    candidate.executionVenue = provenance.executionVenue;
    candidate.marketDataProvider = provenance.marketDataProvider;
    candidate.executionEligible = provenance.executionEligible;
    symbols.push(candidate.symbol);
    timeframes.push(candidate.timeframe);
    payloads.push(JSON.stringify(candidate));
  }
  await client.query(
    `INSERT INTO public.scanner_candidate_snapshots
      (symbol, timeframe, exchange, candidate_json, scanned_at)
     SELECT u.symbol, u.timeframe, 'BINANCE', u.candidate_json, NOW()
     FROM unnest($1::text[], $2::text[], $3::jsonb[]) AS u(symbol, timeframe, candidate_json)
     ON CONFLICT (symbol, timeframe) DO UPDATE SET
       exchange = EXCLUDED.exchange,
       candidate_json = CASE
         WHEN public.scanner_candidate_snapshots.candidate_json - 'scannedAt'
              IS DISTINCT FROM EXCLUDED.candidate_json - 'scannedAt'
         THEN EXCLUDED.candidate_json
         ELSE public.scanner_candidate_snapshots.candidate_json
       END,
       scanned_at = EXCLUDED.scanned_at
     WHERE public.scanner_candidate_snapshots.candidate_json - 'scannedAt'
           IS DISTINCT FROM EXCLUDED.candidate_json - 'scannedAt'
        OR public.scanner_candidate_snapshots.scanned_at < NOW() - INTERVAL '3 minutes'`,
    [symbols, timeframes, payloads],
  );
}

type ScannerUniverseInput = {
  timeframe: '5m' | '15m' | '1h' | '4h';
  coverage: ScannerCoverage;
  symbol: string;
  rank: ScannerRank | null;
  page: number;
  limit: number;
  maxAgeSeconds: number;
};

type ScannerUniverseRow = ScannerInstrument & { candidate: MarketScannerCandidate | null };

export async function getSavedScannerUniverse(input: ScannerUniverseInput) {
  const result = await query<{
    rows: ScannerUniverseRow[]; matching_count: number; eligible_count: number;
    saved_count: number; latest_saved_at: string | null; universe_synced_at: string | null;
    recent_until: number[];
  }>(
    `WITH eligible AS (
       SELECT coin.symbol, coin.base_asset, snapshot.scanned_at, snapshot.candidate_json
         FROM public.scanner_coin_configs coin
         LEFT JOIN public.scanner_candidate_snapshots snapshot
           ON snapshot.exchange = coin.exchange AND snapshot.symbol = coin.symbol AND snapshot.timeframe = $1
        WHERE coin.exchange = 'BINANCE' AND coin.quote_asset = 'USDT'
          AND coin.contract_type = 'PERPETUAL' AND coin.trading_status = 'TRADING' AND coin.is_enabled
          AND coin.symbol = coin.base_asset || 'USDT'
          AND LENGTH(coin.base_asset) BETWEEN 1 AND 20
     ), observations AS (
       SELECT scanned_at,
              CASE WHEN pg_input_is_valid(candidate_json->>'lastCandleCloseAt', 'timestamptz')
                   THEN (candidate_json->>'lastCandleCloseAt')::timestamptz END AS candle_at
         FROM eligible
        WHERE candidate_json->>'status' IN ('READY', 'WAIT')
          AND CASE WHEN jsonb_typeof(candidate_json->'price') = 'number'
                   THEN (candidate_json->>'price')::numeric > 0 ELSE FALSE END
     ), selection AS (
       SELECT * FROM eligible WHERE $2::text = 'eligible' OR ($2 = 'saved' AND scanned_at IS NOT NULL)
       UNION ALL
       SELECT wanted.symbol, eligible.base_asset, eligible.scanned_at, eligible.candidate_json
         FROM unnest($3::text[]) AS wanted(symbol)
         LEFT JOIN eligible ON eligible.symbol = wanted.symbol
        WHERE $2 = 'watchlist'
     ), matching AS (
       SELECT * FROM selection WHERE starts_with(symbol, $4)
         AND ($5::text IS NULL OR candidate_json->'marketRank' ? $5)
     ), result_page AS (
       SELECT * FROM matching
        ORDER BY CASE WHEN $2 = 'saved' AND candidate_json->>'status' = 'READY' THEN 0 ELSE 1 END,
                 CASE WHEN $2 = 'saved' THEN scanned_at END DESC NULLS LAST,
                 symbol
        LIMIT $6 OFFSET $7
     )
     SELECT (SELECT count(*)::int FROM matching) AS matching_count,
            (SELECT count(*)::int FROM eligible) AS eligible_count,
            (SELECT count(scanned_at)::int FROM eligible) AS saved_count,
            (SELECT max(scanned_at)::text FROM eligible) AS latest_saved_at,
            COALESCE((SELECT jsonb_agg(EXTRACT(EPOCH FROM (candle_at + $8 * interval '1 second')) * 1000)
              FROM observations WHERE candle_at <= scanned_at AND scanned_at <= statement_timestamp()
                AND candle_at >= statement_timestamp() - $8 * interval '1 second'), '[]'::jsonb) AS recent_until,
            (SELECT last_success_at::text FROM public.scanner_sync_state WHERE singleton) AS universe_synced_at,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'symbol', symbol, 'baseAsset', base_asset, 'eligible', base_asset IS NOT NULL,
              'watchlist', symbol = ANY($3::text[]), 'savedScanAt', scanned_at, 'candidate', candidate_json
            ) ORDER BY CASE WHEN $2 = 'saved' THEN scanned_at END DESC NULLS LAST, symbol) FROM result_page), '[]'::jsonb) AS rows`,
    [input.timeframe, input.coverage, watchlist.symbols, input.symbol, input.rank, input.limit, (input.page - 1) * input.limit, input.maxAgeSeconds],
  );
  const row = result.rows[0];
  return { ...row, watchlist_count: watchlist.symbols.length };
}
