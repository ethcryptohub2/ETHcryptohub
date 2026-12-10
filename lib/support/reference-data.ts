import { calculateRsi } from '../adaptive-protection';
import { query } from '../db';

export const issuerUrl = 'https://www.direxion.com/product/daily-semiconductor-bull-bear-3x-etfs';
type Observation = { date: string; close: number };
export function issuerSeries(html: string): Observation[] {
  const script = html.match(/<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/);
  if (!script) return [];
  const rows = JSON.parse(script[1]).props?.pageProps?.ssrData?.thirtyDayPricing?.SOXL;
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row.Ticker === 'SOXL' && /^\d{8}$/.test(row.TradeDate)).map(row => ({
    date: row.TradeDate.slice(4) + '-' + row.TradeDate.slice(0,2) + '-' + row.TradeDate.slice(2,4),
    close: row.MarketClosingPrice,
  }));
}

// Yahoo Finance Terms of Service, read 2026-12-11, prohibit automated collection
// and commercial reuse without Yahoo's express prior permission. query1.finance.yahoo.com
// is not a documented finance API. Equity and ETF closes are therefore not fetched.
const EQUITY_TICKERS = new Set(['SOXL', 'AAPL', 'NVDA', 'TSLA', 'MSFT', 'CAT']);
const REQUEST_MS = 3500;

export function parseFrankfurterRates(payload: unknown, quote: string): Observation[] {
  const rows: Observation[] = [];
  const accept = (date: unknown, close: unknown) => {
    if (typeof date === 'string' && typeof close === 'number' && Number.isFinite(close) && close > 0) {
      rows.push({ date, close });
    }
  };
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (!item || typeof item !== 'object') continue;
      const row = item as { date?: unknown; quote?: unknown; rate?: unknown };
      if (typeof row.quote === 'string' && row.quote !== quote) continue;
      accept(row.date, row.rate);
    }
    return rows;
  }
  if (payload && typeof payload === 'object') {
    const body = payload as { date?: unknown; rate?: unknown; rates?: Record<string, Record<string, number>> };
    accept(body.date, body.rate);
    if (body.rates && typeof body.rates === 'object') {
      for (const [date, rates] of Object.entries(body.rates)) accept(date, rates?.[quote]);
    }
  }
  return rows;
}

const cache = new Map<string, { until: number; value: Promise<string | null> }>();
let retryAfter = 0;
function validRows(rows: Observation[]) {
  const today = new Date().toISOString().slice(0,10);
  return rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.date <= today && r.close > 0 && Number.isFinite(r.close)).sort((a,b) => a.date.localeCompare(b.date));
}
function ema(values: number[], period: number) {
  let value = values.slice(0,period).reduce((a,b) => a+b,0)/period;
  for (const close of values.slice(period)) value += (close-value)*2/(period+1);
  return value;
}
function summarize(rows: Observation[], source: string) {
  const series = validRows(rows);
  const last = series.at(-1);
  if (!last || Date.now()-Date.parse(last.date) > 7*86400000) return null;
  const prices = series.map(r => r.close);
  const prior = prices.at(-2);
  const recent = prices.slice(-20);
  const rsi = calculateRsi(series.map(r => ({ close: r.close })));
  const macd = prices.length >= 26 ? ema(prices,12) - ema(prices,26) : null;
  return [
    source, 'Historical daily observations. No intraday quote or exact trade time.',
    'Observation date ' + last.date + ', value ' + last.close,
    prior ? 'Prior observation ' + prior + ', change % ' + ((last.close/prior-1)*100).toFixed(2) : '',
    prices.length >= 20 ? 'EMA9 '+ema(prices,9).toFixed(4)+', EMA20 '+ema(prices,20).toFixed(4)+', 20-observation closing range '+Math.min(...recent)+' to '+Math.max(...recent) : '',
    rsi === null ? '' : 'Wilder RSI14 ' + rsi.toFixed(2),
    macd === null ? '' : 'MACD line (12,26) ' + macd.toFixed(4),
    'Only supplied indicators are available. Closing range is descriptive.',
  ].filter(Boolean).join('. ');
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type ReferenceDeps = {
  fetchImpl?: FetchLike;
  readCache?: (key: string) => Promise<Observation[]>;
  writeCache?: (key: string, rows: Observation[]) => Promise<void>;
};

async function defaultReadCache(key: string): Promise<Observation[]> {
  try {
    const stored = (await query<{ value_json: Observation[] }>('SELECT value_json FROM public.app_settings WHERE key=$1', [key])).rows[0]?.value_json;
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}
async function defaultWriteCache(key: string, rows: Observation[]): Promise<void> {
  await query(
    'INSERT INTO public.app_settings(key,value_json,updated_at) VALUES ($1,$2::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=NOW()',
    [key, JSON.stringify(rows)],
  );
}

function frankfurterUrl(base: string, quote: string) {
  const from = new Date(Date.now()-60*86400000).toISOString().slice(0,10);
  const params = new URLSearchParams({ base, quotes: quote, from });
  const path = base === 'XAU' || quote === 'XAU' ? '/v2/rates' : '/v2/providers/ecb/rates';
  return 'https://api.frankfurter.dev' + path + '?' + params.toString();
}

export async function loadReferenceFactsWith(ticker: string, deps: ReferenceDeps = {}): Promise<string | null> {
  if (EQUITY_TICKERS.has(ticker)) return null;
  if (!/^[A-Z]{3}\/[A-Z]{3}$/.test(ticker)) return null;
  const [base, quote] = ticker.split('/');
  const key = 'support_fx_' + ticker.toLowerCase().replace('/', '_') + '_closes';
  const readCache = deps.readCache ?? defaultReadCache;
  const writeCache = deps.writeCache ?? defaultWriteCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const source = base === 'XAU' || quote === 'XAU'
    ? 'Frankfurter daily reference rates, ' + ticker + '. Reference rates are not for transactions'
    : 'European Central Bank daily reference rates via Frankfurter, ' + ticker + '. Source: ECB statistics. Reference rates are not for transactions';
  let rows: Observation[] = [];
  if (Date.now() >= retryAfter) {
    try {
      const res = await fetchImpl(frankfurterUrl(base, quote), { signal: AbortSignal.timeout(REQUEST_MS), cache: 'no-store' });
      if (res.status === 429) retryAfter = Date.now() + Math.max(60000, (Number(res.headers.get('retry-after')) || 60) * 1000);
      if (res.ok) rows = parseFrankfurterRates(await res.json(), quote);
    } catch {
      rows = [];
    }
  }
  if (rows.length) {
    try {
      await writeCache(key, rows);
    } catch {
      // A failed cache write must not discard the series already fetched.
    }
    return summarize(rows, source);
  }
  try {
    rows = await readCache(key);
  } catch {
    rows = [];
  }
  return summarize(rows, source + ' Cached after the live request was unavailable.');
}

async function load(ticker: string) {
  return loadReferenceFactsWith(ticker);
}
export function loadReferenceFacts(ticker: string) {
  const hit = cache.get(ticker);
  if (hit && hit.until>Date.now()) return hit.value;
  const value = load(ticker).catch(()=>null);
  cache.set(ticker,{value,until:Date.now()+15*60000});
  return value;
}
