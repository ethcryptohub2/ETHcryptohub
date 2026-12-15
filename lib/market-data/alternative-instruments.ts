export type AlternativeMarketProvider = 'BYBIT_PUBLIC' | 'OKX_PUBLIC' | 'GATEIO_PUBLIC';

export interface AlternativeInstrument {
  providerSymbol: string;
  baseAsset: string;
  quoteAsset: string;
  priceMultiplier: number;
  contractMultiplier: number | null;
}

interface ProviderInstrumentRecord {
  providerSymbol: string;
  baseAsset: string;
  quoteAsset: string;
  status: string;
  contractMultiplier: number | null;
}

interface InstrumentCacheEntry {
  expiresAt: number;
  records: ProviderInstrumentRecord[];
  error?: string;
}

const INSTRUMENT_CACHE_TTL_MS = 10 * 60_000;
const MAX_BYBIT_INSTRUMENT_PAGES = 4;
const caches = new WeakMap<typeof fetch, Map<AlternativeMarketProvider, InstrumentCacheEntry>>();
const inFlight = new WeakMap<typeof fetch, Map<AlternativeMarketProvider, Promise<ProviderInstrumentRecord[]>>>();
const VERIFIED_UNIT_ALIASES = new Map<string, { root: string; units: number }>([
  ['SATS', { root: 'SATS', units: 1 }],
  ['1000SATS', { root: 'SATS', units: 1_000 }],
  ['10000SATS', { root: 'SATS', units: 10_000 }],
  ['SHIB', { root: 'SHIB', units: 1 }],
  ['1000SHIB', { root: 'SHIB', units: 1_000 }],
  ['SHIB1000', { root: 'SHIB', units: 1_000 }],
  ['CHEEMS', { root: 'CHEEMS', units: 1 }],
  ['1000CHEEMS', { root: 'CHEEMS', units: 1_000 }],
  ['BABYDOGE', { root: 'BABYDOGE', units: 1 }],
  ['1MBABYDOGE', { root: 'BABYDOGE', units: 1_000_000 }],
  ['MBABYDOGE', { root: 'BABYDOGE', units: 1_000_000 }],
]);

async function requestJson(
  request: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([
      Promise.resolve().then(async () => {
        const response = await request(url, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error(`http_${response.status}`);
        return response.json();
      }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseUnitBase(baseAsset: string): { root: string; units: number } {
  const base = baseAsset.trim().toUpperCase();
  const aliased = VERIFIED_UNIT_ALIASES.get(base);
  if (aliased) return aliased;
  const numericPrefix = /^(1000000|10000|1000|100|10)([A-Z]{2,})$/.exec(base);
  if (numericPrefix) {
    return { root: numericPrefix[2], units: Number(numericPrefix[1]) };
  }
  const millionPrefix = /^1M([A-Z]{2,})$/.exec(base);
  if (millionPrefix) {
    return { root: millionPrefix[1], units: 1_000_000 };
  }
  return { root: base, units: 1 };
}

function positiveNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function discoverBybit(request: typeof fetch, timeoutMs: number): Promise<ProviderInstrumentRecord[]> {
  const records: ProviderInstrumentRecord[] = [];
  const deadline = Date.now() + timeoutMs;
  let cursor = '';
  for (let page = 0; page < MAX_BYBIT_INSTRUMENT_PAGES; page += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('timeout');
    const url = new URL('https://api.bybit.com/v5/market/instruments-info');
    url.searchParams.set('category', 'linear');
    url.searchParams.set('limit', '1000');
    if (cursor) url.searchParams.set('cursor', cursor);
    const body = asRecord(await requestJson(request, url.toString(), remaining));
    const result = asRecord(body?.result);
    if (body?.retCode !== 0 || !Array.isArray(result?.list)) throw new Error('invalid_instrument_response');
    for (const value of result.list) {
      const item = asRecord(value);
      if (
        item?.status !== 'Trading' ||
        item.contractType !== 'LinearPerpetual' ||
        (item.quoteCoin !== 'USDT' && item.quoteCoin !== 'USDC') ||
        typeof item.symbol !== 'string' ||
        typeof item.baseCoin !== 'string'
      ) continue;
      records.push({
        providerSymbol: item.symbol,
        baseAsset: item.baseCoin,
        quoteAsset: item.quoteCoin,
        status: 'TRADING',
        contractMultiplier: positiveNumber(item.contractSize),
      });
    }
    cursor = typeof result.nextPageCursor === 'string' ? result.nextPageCursor : '';
    if (!cursor) break;
    if (page === MAX_BYBIT_INSTRUMENT_PAGES - 1) throw new Error('instrument_pages_truncated');
  }
  return records;
}

async function discoverOkx(request: typeof fetch, timeoutMs: number): Promise<ProviderInstrumentRecord[]> {
  const body = asRecord(await requestJson(
    request,
    'https://www.okx.com/api/v5/public/instruments?instType=SWAP',
    timeoutMs,
  ));
  if (body?.code !== '0' || !Array.isArray(body.data)) throw new Error('invalid_instrument_response');
  const records: ProviderInstrumentRecord[] = [];
  for (const value of body.data) {
    const item = asRecord(value);
    if (item?.state !== 'live' || typeof item.instId !== 'string') continue;
    const parts = item.instId.split('-');
    const instQuote = parts[1]?.toUpperCase();
    if (instQuote !== 'USDT' && instQuote !== 'USDC' && instQuote !== 'USD') continue;
    const baseAsset = typeof item.ctValCcy === 'string' && instQuote !== 'USD'
      ? item.ctValCcy
      : parts[0];
    records.push({
      providerSymbol: item.instId,
      baseAsset,
      quoteAsset: instQuote,
      status: 'TRADING',
      contractMultiplier: positiveNumber(item.ctVal),
    });
  }
  return records;
}

async function discoverGateIo(request: typeof fetch, timeoutMs: number): Promise<ProviderInstrumentRecord[]> {
  const body = await requestJson(
    request,
    'https://api.gateio.ws/api/v4/futures/usdt/contracts',
    timeoutMs,
  );
  if (!Array.isArray(body)) throw new Error('invalid_instrument_response');
  const records: ProviderInstrumentRecord[] = [];
  for (const value of body) {
    const item = asRecord(value);
    if (
      !item ||
      item.in_delisting === true ||
      typeof item.name !== 'string' ||
      !item.name.endsWith('_USDT')
    ) continue;
    records.push({
      providerSymbol: item.name,
      baseAsset: item.name.slice(0, -5),
      quoteAsset: 'USDT',
      status: 'TRADING',
      contractMultiplier: positiveNumber(item.quanto_multiplier),
    });
  }
  return records;
}

async function loadInstrumentRecords(
  provider: AlternativeMarketProvider,
  request: typeof fetch,
  timeoutMs: number,
): Promise<ProviderInstrumentRecord[]> {
  const now = Date.now();
  let providerCache = caches.get(request);
  if (!providerCache) {
    providerCache = new Map();
    caches.set(request, providerCache);
  }
  const cached = providerCache.get(provider);
  if (cached && cached.expiresAt > now) {
    if (cached.error) throw new Error(cached.error);
    return cached.records;
  }

  let providerFlights = inFlight.get(request);
  if (!providerFlights) {
    providerFlights = new Map();
    inFlight.set(request, providerFlights);
  }
  const existing = providerFlights.get(provider);
  if (existing) return existing;

  const discovery = (async () => {
    switch (provider) {
      case 'BYBIT_PUBLIC': return discoverBybit(request, timeoutMs);
      case 'OKX_PUBLIC': return discoverOkx(request, timeoutMs);
      case 'GATEIO_PUBLIC': return discoverGateIo(request, timeoutMs);
    }
  })();
  providerFlights.set(provider, discovery);
  try {
    const records = await discovery;
    providerCache.set(provider, { records, expiresAt: Date.now() + INSTRUMENT_CACHE_TTL_MS });
    return records;
  } catch (error) {
    const message = error instanceof Error && /^(timeout|http_\d{3}|invalid_instrument_response|instrument_pages_truncated)$/.test(error.message)
      ? error.message
      : 'instrument_discovery_failed';
    providerCache.set(provider, {
      records: [],
      expiresAt: Date.now() + 10_000,
      error: message,
    });
    throw new Error(message);
  } finally {
    if (providerFlights.get(provider) === discovery) providerFlights.delete(provider);
  }
}

export function isCanonicalUsdtPerpetualSymbol(canonicalSymbol: string): boolean {
  const symbol = canonicalSymbol.trim().toUpperCase();
  if (!symbol || symbol.endsWith('USD_PERP') || symbol.endsWith('USD1') || symbol.endsWith('USDC')) {
    return false;
  }
  if (!symbol.endsWith('USDT') || symbol.length <= 4) return false;
  const base = symbol.slice(0, -4);
  return /^[\p{L}\p{N}]{1,20}$/u.test(base);
}

export function isProviderCompatibleSymbol(
  provider: AlternativeMarketProvider,
  canonicalSymbol: string,
): boolean {
  const symbol = canonicalSymbol.trim().toUpperCase();
  if (!symbol || symbol.endsWith('USD_PERP') || symbol.endsWith('USD1')) {
    return false;
  }
  if (symbol.endsWith('U') && !symbol.endsWith('USDT') && !symbol.endsWith('USDC')) {
    return false;
  }
  if (provider === 'GATEIO_PUBLIC') {
    return isCanonicalUsdtPerpetualSymbol(symbol);
  }
  return isCanonicalUsdtPerpetualSymbol(symbol) || (symbol.endsWith('USDC') && symbol.length > 4);
}

export async function resolveAlternativeInstrument(
  provider: AlternativeMarketProvider,
  canonicalSymbol: string,
  request: typeof fetch = globalThis.fetch,
  timeoutMs = 3_000,
): Promise<AlternativeInstrument | null> {
  const symbol = canonicalSymbol.trim().toUpperCase();
  if (!isProviderCompatibleSymbol(provider, symbol)) {
    return null;
  }
  let targetBase: string;
  let targetQuote: string;
  if (symbol.endsWith('USD_PERP')) {
    targetBase = symbol.slice(0, -8);
    targetQuote = 'USD';
  } else if (symbol.endsWith('USDT')) {
    targetBase = symbol.slice(0, -4);
    targetQuote = 'USDT';
  } else if (symbol.endsWith('USDC')) {
    targetBase = symbol.slice(0, -4);
    targetQuote = 'USDC';
  } else if (symbol.endsWith('USD1')) {
    targetBase = symbol.slice(0, -4);
    targetQuote = 'USD1';
  } else if (symbol.endsWith('U') && symbol.length >= 4) {
    targetBase = symbol.slice(0, -1);
    targetQuote = 'U';
  } else {
    return null;
  }
  const targetUnits = parseUnitBase(targetBase);
  const records = await loadInstrumentRecords(provider, request, timeoutMs);
  const canonicalMatchTarget = targetQuote === 'USD' ? `${targetBase}USD` : symbol;
  const matches = records
    .filter((record) => {
      if (record.quoteAsset !== targetQuote) return false;
      const normalizedProviderSymbol = record.providerSymbol.replace(/[-_]/g, '').replace(/SWAP$/i, '').toUpperCase();
      if (normalizedProviderSymbol === canonicalMatchTarget) return true;
      return parseUnitBase(record.baseAsset).root === targetUnits.root;
    })
    .sort((left, right) => {
      const leftExact = left.providerSymbol.replace(/[-_]/g, '').replace(/SWAP$/i, '').toUpperCase() === canonicalMatchTarget;
      const rightExact = right.providerSymbol.replace(/[-_]/g, '').replace(/SWAP$/i, '').toUpperCase() === canonicalMatchTarget;
      if (leftExact !== rightExact) return leftExact ? -1 : 1;
      const leftUnits = parseUnitBase(left.baseAsset).units;
      const rightUnits = parseUnitBase(right.baseAsset).units;
      return Math.abs(Math.log(leftUnits / targetUnits.units)) - Math.abs(Math.log(rightUnits / targetUnits.units));
    });
  const match = matches[0];
  if (!match) return null;
  const providerUnits = parseUnitBase(match.baseAsset).units;
  const priceMultiplier = targetUnits.units / providerUnits;
  if (!Number.isFinite(priceMultiplier) || priceMultiplier <= 0) return null;
  return {
    providerSymbol: match.providerSymbol,
    baseAsset: match.baseAsset,
    quoteAsset: targetQuote,
    priceMultiplier,
    contractMultiplier: match.contractMultiplier,
  };
}
