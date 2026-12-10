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
async function load(ticker: string) {
  if (ticker === 'SOXL') {
    let rows: Observation[] = [];
    try {
      const res = await fetch(issuerUrl,{signal:AbortSignal.timeout(5500),cache:'no-store'});
      if (res.ok) rows = validRows(issuerSeries(await res.text()));
    } catch { /* Use last dated issuer observations. */ }
    const key = 'support_soxl_issuer_closes';
    if (rows.length) {
      await query('INSERT INTO public.app_settings(key,value_json,updated_at) VALUES ($1,$2::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=NOW()', [key,JSON.stringify(rows)]);
    } else {
      rows = (await query<{value_json: Observation[]}>('SELECT value_json FROM public.app_settings WHERE key=$1',[key])).rows[0]?.value_json ?? [];
    }
    return summarize(rows,'Direxion issuer daily market closing prices, USD per SOXL share');
  }
  if (!/^[A-Z]{3}\/[A-Z]{3}$/.test(ticker) || Date.now()<retryAfter) return null;
  const [base,quote] = ticker.split('/');
  const from = new Date(Date.now()-60*86400000).toISOString().slice(0,10);
  const res = await fetch('https://api.frankfurter.dev/v2/rates?'+new URLSearchParams({base,quotes:quote,from}),{signal:AbortSignal.timeout(5500),cache:'no-store'});
  if (res.status===429) retryAfter=Date.now()+Math.max(60000,(Number(res.headers.get('retry-after'))||60)*1000);
  if (!res.ok) return null;
  const rows = await res.json() as Array<{base:string;quote:string;date:string;rate:number}>;
  return summarize(rows.filter(r=>r.base===base && r.quote===quote).map(r=>({date:r.date,close:r.rate})), 'Frankfurter daily reference rates, '+ticker);
}
export function loadReferenceFacts(ticker: string) {
  const hit = cache.get(ticker);
  if (hit && hit.until>Date.now()) return hit.value;
  const value = load(ticker).catch(()=>null);
  cache.set(ticker,{value,until:Date.now()+15*60000});
  return value;
}
