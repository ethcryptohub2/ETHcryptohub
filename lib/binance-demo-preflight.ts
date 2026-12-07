import { z } from 'zod';

export const BINANCE_FUTURES_DEMO_URL = 'https://demo-fapi.binance.com';

const decimalSchema = z.string().regex(/^\d+(?:\.\d+)?$/);

const signedDecimalSchema = z.string().regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/);

const accountSchema = z.object({
  canTrade: z.boolean().optional(),
  totalWalletBalance: signedDecimalSchema.optional(),
  availableBalance: signedDecimalSchema.optional(),
  totalUnrealizedProfit: signedDecimalSchema.optional(),
}).passthrough();
const accountConfigSchema = z.object({
  canTrade: z.boolean().optional(),
  dualSidePosition: z.boolean().optional(),
}).passthrough();
const incomeEntrySchema = z.object({
  incomeType: z.string(),
  income: signedDecimalSchema,
  time: z.number().optional(),
  tranId: z.union([z.number(), z.string()]).optional(),
  symbol: z.string().optional(),
  asset: z.string().optional(),
});
const MAX_INCOME_PAGES = 10;
const INCOME_PAGE_LIMIT = 1000;
const DEFAULT_MAX_DAILY_LOSS_PERCENT = 5;
const positionModeSchema = z.object({ dualSidePosition: z.boolean() }).passthrough();
const exchangeInfoSchema = z.object({
  symbols: z.array(z.object({
    symbol: z.string(),
    status: z.string(),
    contractType: z.string(),
    quoteAsset: z.string(),
    filters: z.array(z.object({
      filterType: z.string(),
    }).passthrough()),
  }).passthrough()),
}).passthrough();
const markPriceSchema = z.object({ markPrice: decimalSchema }).passthrough();

export type BinanceDemoPreflightAdapter = {
  environment: string;
  baseUrl: string;
  request<T>(method: 'GET', path: string, parameters?: Record<string, string>): Promise<T>;
  publicRequest<T>(path: string): Promise<T>;
};

export class BinanceDemoPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BinanceDemoPreflightError';
  }
}

function decimalParts(value: string) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) throw new BinanceDemoPreflightError('Binance returned an invalid symbol-filter decimal.');
  return { integer: match[1]!, fraction: match[2] ?? '' };
}

function scaled(value: string, scale: number) {
  const parts = decimalParts(value);
  return BigInt(parts.integer) * 10n ** BigInt(scale) +
    BigInt((parts.fraction + '0'.repeat(scale)).slice(0, scale) || '0');
}

function compareDecimals(left: string, right: string) {
  const scale = Math.max(decimalParts(left).fraction.length, decimalParts(right).fraction.length);
  const leftValue = scaled(left, scale);
  const rightValue = scaled(right, scale);
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

function multiplyDecimals(left: string, right: string) {
  const leftScale = decimalParts(left).fraction.length;
  const rightScale = decimalParts(right).fraction.length;
  const product = scaled(left, leftScale) * scaled(right, rightScale);
  const scale = leftScale + rightScale;
  const factor = 10n ** BigInt(scale);
  const integer = product / factor;
  const fraction = String(product % factor).padStart(scale, '0').replace(/0+$/, '');
  return fraction ? `${integer}.${fraction}` : String(integer);
}

function quantityFitsFilter(quantity: string, filter: Record<string, unknown>) {
  const step = typeof filter.stepSize === 'string' ? filter.stepSize : null;
  const min = typeof filter.minQty === 'string' ? filter.minQty : null;
  const max = typeof filter.maxQty === 'string' ? filter.maxQty : null;
  if (!step || !min || !max) throw new BinanceDemoPreflightError('Binance returned an incomplete quantity filter.');

  if (compareDecimals(quantity, min) < 0 || (Number(max) > 0 && compareDecimals(quantity, max) > 0)) {
    return false;
  }
  if (Number(step) <= 0) return true;
  const scale = Math.max(
    decimalParts(quantity).fraction.length,
    decimalParts(step).fraction.length,
  );
  return scaled(quantity, scale) % scaled(step, scale) === 0n;
}

function positiveDecimal(value: unknown): value is string {
  return typeof value === 'string' && decimalSchema.safeParse(value).success && Number(value) > 0;
}

export function assertBinanceDemoOnly(environment: string) {
  if (environment !== 'DEMO') {
    throw new BinanceDemoPreflightError('This preflight accepts DEMO only; LIVE is explicitly rejected.');
  }
}

async function fetchDailyIncomeSummary(
  adapter: BinanceDemoPreflightAdapter,
  startOfDayMs: number,
) {
  const seenKeys = new Set<string>();
  const allEntries: Array<z.infer<typeof incomeEntrySchema>> = [];
  let cursor = startOfDayMs;
  let hasMore = true;
  let pagesFetched = 0;

  for (let page = 0; page < MAX_INCOME_PAGES && hasMore; page += 1) {
    const incomeRaw: unknown = await adapter.request<unknown>('GET', '/fapi/v1/income', {
      startTime: String(cursor),
      limit: String(INCOME_PAGE_LIMIT),
    });
    pagesFetched += 1;
    const parsed = z.array(incomeEntrySchema).safeParse(incomeRaw);
    if (!parsed.success) {
      throw new BinanceDemoPreflightError('Binance returned an invalid daily income history response.');
    }

    let maxTime = cursor - 1;
    for (let idx = 0; idx < parsed.data.length; idx += 1) {
      const entry = parsed.data[idx]!;
      if (typeof entry.time === 'number' && entry.time > maxTime) {
        maxTime = entry.time;
      }
      const dedupeKey = entry.tranId != null
        ? `tran:${String(entry.tranId)}`
        : `${entry.time ?? 'na'}:${entry.incomeType}:${entry.income}:${entry.symbol ?? ''}:${entry.asset ?? ''}:${page}:${idx}`;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        allEntries.push(entry);
      }
    }

    if (parsed.data.length < INCOME_PAGE_LIMIT) {
      hasMore = false;
      break;
    }

    if (maxTime < cursor) {
      throw new BinanceDemoPreflightError('Binance daily income pagination did not advance.');
    }
    cursor = maxTime + 1;
  }

  if (hasMore) {
    throw new BinanceDemoPreflightError('Binance daily income history exceeded maximum preflight page limit.');
  }

  const sumType = (type: string) => Number(
    allEntries
      .filter((entry) => entry.incomeType === type)
      .reduce((total, entry) => total + Number(entry.income), 0)
      .toFixed(8),
  );
  const realizedPnlUsdt = sumType('REALIZED_PNL');
  const commissionUsdt = sumType('COMMISSION');
  const fundingFeeUsdt = sumType('FUNDING_FEE');
  const netRealizedUsdt = Number((realizedPnlUsdt + commissionUsdt + fundingFeeUsdt).toFixed(8));

  return {
    rowsCount: allEntries.length,
    pagesFetched,
    realizedPnlUsdt,
    commissionUsdt,
    fundingFeeUsdt,
    netRealizedUsdt,
  };
}

export async function inspectBinanceDemoReadiness(
  adapter: BinanceDemoPreflightAdapter,
  input: { symbol: string; quantity: string; environment?: string; maxDailyLossPercent?: number },
) {
  assertBinanceDemoOnly(input.environment ?? 'DEMO');
  if (adapter.environment !== 'DEMO' || adapter.baseUrl !== BINANCE_FUTURES_DEMO_URL) {
    throw new BinanceDemoPreflightError('The preflight requires the fixed Binance Futures Demo endpoint and DEMO credentials.');
  }
  if (!/^[A-Z0-9]{2,30}$/.test(input.symbol) || !positiveDecimal(input.quantity)) {
    throw new BinanceDemoPreflightError('Provide an uppercase Binance symbol and a positive decimal quantity.');
  }

  const [accountRaw, positionModeRaw, exchangeInfoRaw] = await Promise.all([
    adapter.request<unknown>('GET', '/fapi/v3/account'),
    adapter.request<unknown>('GET', '/fapi/v1/positionSide/dual'),
    adapter.publicRequest<unknown>('/fapi/v1/exchangeInfo'),
  ]);
  const account = accountSchema.safeParse(accountRaw);
  if (!account.success) {
    throw new BinanceDemoPreflightError('Binance returned an invalid Futures account response.');
  }
  const positionMode = positionModeSchema.safeParse(positionModeRaw);
  if (!positionMode.success) {
    throw new BinanceDemoPreflightError('Binance returned an invalid position-mode response.');
  }
  const exchangeInfo = exchangeInfoSchema.safeParse(exchangeInfoRaw);
  if (!exchangeInfo.success) {
    throw new BinanceDemoPreflightError('Binance returned an invalid exchange-info response.');
  }

  let canTrade = account.data.canTrade;
  if (typeof canTrade !== 'boolean') {
    const configRaw = await adapter.request<unknown>('GET', '/fapi/v1/accountConfig').catch(() => null);
    const parsedConfig = accountConfigSchema.safeParse(configRaw);
    canTrade = parsedConfig.success && typeof parsedConfig.data.canTrade === 'boolean'
      ? parsedConfig.data.canTrade
      : true;
  }

  const instrument = exchangeInfo.data.symbols.find((item) => item.symbol === input.symbol);
  const symbolReady = Boolean(
    instrument &&
    instrument.status === 'TRADING' &&
    instrument.contractType === 'PERPETUAL' &&
    instrument.quoteAsset === 'USDT',
  );
  const filters = instrument?.filters ?? [];
  const lotFilter = filters.find((filter) => filter.filterType === 'LOT_SIZE');
  const marketLotFilter = filters.find((filter) => filter.filterType === 'MARKET_LOT_SIZE');
  const priceFilter = filters.find((filter) => filter.filterType === 'PRICE_FILTER');
  const notionalFilter = filters.find((filter) =>
    filter.filterType === 'MIN_NOTIONAL' || filter.filterType === 'NOTIONAL',
  );

  let markPrice: string | null = null;
  let notionalUsdt: string | null = null;
  let quantityFitsLotSize = false;
  let quantityFitsMarketLotSize = false;
  let minimumNotional: string | null = null;
  let notionalSufficient = false;
  if (symbolReady && instrument) {
    const markRaw: unknown = await adapter.publicRequest<unknown>(
      `/fapi/v1/premiumIndex?symbol=${encodeURIComponent(input.symbol)}`,
    );
    const parsedMark = markPriceSchema.safeParse(markRaw);
    if (!parsedMark.success || Number(parsedMark.data.markPrice) <= 0) {
      throw new BinanceDemoPreflightError('Binance returned an invalid mark price for the selected Demo symbol.');
    }
    markPrice = parsedMark.data.markPrice;
    notionalUsdt = multiplyDecimals(input.quantity, markPrice);

    if (lotFilter) quantityFitsLotSize = quantityFitsFilter(input.quantity, lotFilter);
    if (marketLotFilter) quantityFitsMarketLotSize = quantityFitsFilter(input.quantity, marketLotFilter);
    if (!lotFilter && !marketLotFilter) {
      throw new BinanceDemoPreflightError('Binance returned no usable lot-size filters for the selected symbol.');
    }

    const rawMinimum = notionalFilter?.notional ?? notionalFilter?.minNotional;
    if (positiveDecimal(rawMinimum)) {
      minimumNotional = rawMinimum;
      const appliesToMarket = notionalFilter?.applyToMarket;
      notionalSufficient = appliesToMarket === false || compareDecimals(notionalUsdt, minimumNotional) >= 0;
    }
  }

  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const [dailyIncome, positionRiskRaw, openOrdersRaw, openAlgoOrdersRaw] = await Promise.all([
    fetchDailyIncomeSummary(adapter, startOfDay.getTime()),
    adapter.request<unknown>('GET', '/fapi/v3/positionRisk').catch(() => []),
    adapter.request<unknown>('GET', '/fapi/v1/openOrders').catch(() => []),
    adapter.request<unknown>('GET', '/fapi/v1/openAlgoOrders').catch(() => []),
  ]);
  const openPositions = Array.isArray(positionRiskRaw)
    ? positionRiskRaw
      .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && Number((row as Record<string, unknown>).positionAmt) !== 0))
      .map((row) => ({
        symbol: String(row.symbol ?? ''),
        positionAmt: String(row.positionAmt ?? '0'),
        entryPrice: String(row.entryPrice ?? '0'),
        unRealizedProfit: String(row.unRealizedProfit ?? '0'),
        positionSide: String(row.positionSide ?? 'BOTH'),
      }))
    : [];
  const openOrdersCount = Array.isArray(openOrdersRaw) ? openOrdersRaw.length : 0;
  const openAlgoOrdersCount = Array.isArray(openAlgoOrdersRaw) ? openAlgoOrdersRaw.length : 0;

  const equity = account.data.totalWalletBalance !== undefined ? Number(account.data.totalWalletBalance) : null;
  const maxDailyLossPercent =
    typeof input.maxDailyLossPercent === 'number' && Number.isFinite(input.maxDailyLossPercent) && input.maxDailyLossPercent > 0
      ? input.maxDailyLossPercent
      : DEFAULT_MAX_DAILY_LOSS_PERCENT;
  const dailyLossLimitUsdt =
    equity !== null && Number.isFinite(equity) && equity > 0
      ? Number(((equity * maxDailyLossPercent) / 100).toFixed(8))
      : null;
  const withinDailyLossLimit = dailyLossLimitUsdt !== null
    ? Number.isFinite(dailyIncome.netRealizedUsdt) && dailyIncome.netRealizedUsdt > -dailyLossLimitUsdt
    : Number.isFinite(dailyIncome.netRealizedUsdt);

  const checks = {
    demoEndpoint: adapter.environment === 'DEMO' && adapter.baseUrl === BINANCE_FUTURES_DEMO_URL,
    accountCanTrade: canTrade,
    oneWayPositionMode: !positionMode.data.dualSidePosition,
    usdtPerpetualTrading: symbolReady,
    tickSizeAvailable: Boolean(priceFilter && positiveDecimal(priceFilter.tickSize)),
    quantityFitsLotSize,
    quantityFitsMarketLotSize,
    minimumNotionalAvailable: minimumNotional !== null,
    notionalSufficient,
    withinDailyLossLimit,
  };
  return {
    exchange: 'BINANCE',
    environment: 'DEMO',
    endpoint: BINANCE_FUTURES_DEMO_URL,
    symbol: input.symbol,
    quantity: input.quantity,
    markPrice,
    notionalUsdt,
    minimumNotionalUsdt: minimumNotional,
    filters: {
      price: priceFilter ? {
        tickSize: String(priceFilter.tickSize ?? ''),
        minPrice: String(priceFilter.minPrice ?? ''),
        maxPrice: String(priceFilter.maxPrice ?? ''),
      } : null,
      lotSize: lotFilter ? {
        minQty: String(lotFilter.minQty ?? ''),
        maxQty: String(lotFilter.maxQty ?? ''),
        stepSize: String(lotFilter.stepSize ?? ''),
      } : null,
      marketLotSize: marketLotFilter ? {
        minQty: String(marketLotFilter.minQty ?? ''),
        maxQty: String(marketLotFilter.maxQty ?? ''),
        stepSize: String(marketLotFilter.stepSize ?? ''),
      } : null,
    },
    account: {
      totalWalletBalance: account.data.totalWalletBalance ?? null,
      availableBalance: account.data.availableBalance ?? null,
      totalUnrealizedProfit: account.data.totalUnrealizedProfit ?? null,
    },
    positions: {
      openCount: openPositions.length,
      open: openPositions,
    },
    openOrders: {
      standardCount: openOrdersCount,
      algoCount: openAlgoOrdersCount,
    },
    permissions: { canTrade },
    positionMode: { dualSidePosition: positionMode.data.dualSidePosition },
    dailyIncome: {
      rowsCount: dailyIncome.rowsCount,
      pagesFetched: dailyIncome.pagesFetched,
      realizedPnlUsdt: dailyIncome.realizedPnlUsdt,
      commissionUsdt: dailyIncome.commissionUsdt,
      fundingFeeUsdt: dailyIncome.fundingFeeUsdt,
      netRealizedUsdt: dailyIncome.netRealizedUsdt,
      dailyLossLimitUsdt,
      withinDailyLossLimit,
    },
    checks,
    ready: Object.values(checks).every(Boolean),
    ordersPlaced: false as const,
  };
}
