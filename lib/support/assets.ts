import { extractRequestedSymbol } from './coin-analysis';

type Asset = { ticker: string; name: string; category: string; venue: string; description: string };
const equity = (ticker: string, name: string, venue = 'Nasdaq'): Asset =>
  ({ ticker, name, category: 'stock', venue, description: 'Common stock. Returns depend on company performance and equity market conditions.' });
const catalogue = [
  { asset: { ticker: 'SOXL', name: 'Direxion Daily Semiconductor Bull 3X ETF', category: 'leveraged ETF', venue: 'NYSE Arca', description: 'Targets three times the DAILY return of the NYSE Semiconductor Index before fees. Daily reset, compounding and volatility can amplify losses and cause multi-day returns to diverge from three times the index.' }, alias: /\b(soxl|direxion daily semiconductor bull 3x(?: shares| etf)?)\b/i },
  { asset: equity('AAPL', 'Apple Inc.'), alias: /\b(aapl|apple)\b/i },
  { asset: equity('NVDA', 'NVIDIA'), alias: /\b(nvda|nvidia)\b/i },
  { asset: equity('TSLA', 'Tesla'), alias: /\b(tsla|tesla)\b/i },
  { asset: equity('MSFT', 'Microsoft'), alias: /\b(msft|microsoft)\b/i },
  { asset: equity('CAT', 'Caterpillar', 'NYSE'), alias: /\bcaterpillar\b|\bcat (?:stock|shares)\b/i },
  { asset: { ticker: 'XAU/USD', name: 'Gold', category: 'commodity', venue: 'OTC reference market', description: 'USD per troy ounce of gold. Interest rates and currency moves affect valuation.' }, alias: /\b(gold|xau(?:\/?usd)?)\b|सोना|सोने/i },
];
const currencies = 'EUR|USD|JPY|GBP|INR|AUD|CAD|CHF|NZD';
const fx = new RegExp('\\b(' + currencies + ')[ /-]?(' + currencies + ')\\b', 'i');
const market = /\b(analys\w*|analyz\w*|technicals?|price|outlook|trend|momentum|rsi|macd|ema|adx|support|resistance|risk|bullish|bearish|forecast|volume|indicator|chart|kitna|levels?)\b|विश्लेषण|भाव|कीमत|जोखिम|रुझान|तेजी|मंदी/i;
const product = /\b(password|login|account|quota|subscription|ticket|human support|customer support|scanner page|reset time)\b|पासवर्ड/i;
const cryptoNames: Record<string, string> = { BTC: 'Bitcoin', ETH: 'Ethereum', LINK: 'Chainlink', SOL: 'Solana', ADA: 'Cardano', AVAX: 'Avalanche', DOGE: 'Dogecoin', BNB: 'BNB', XRP: 'XRP' };
function identify(message: string, known: Set<string>): Asset | string | null {
  for (const entry of catalogue) if (entry.alias.test(message)) return entry.asset;
  if (/\bcat\b/i.test(message) && !/crypto|token|usdt/i.test(message)) return 'CAT could mean Caterpillar stock or a crypto token. Ask which one.';
  const pair = fx.exec(message);
  if (pair && pair[1].toUpperCase() !== pair[2].toUpperCase()) {
    const ticker = pair.slice(1, 3).join('/').toUpperCase();
    return { ticker, name: ticker, category: 'forex', venue: 'OTC reference market', description: 'Daily reference exchange rate.' };
  }
  const normalized = message.replace(/\b(chainlink|cardano|avalanche)\b/gi, name => ({chainlink:'LINK',cardano:'ADA',avalanche:'AVAX'})[name.toLowerCase()]!);
  const symbol = extractRequestedSymbol(normalized, known);
  if (!symbol) return null;
  const base = symbol.replace(/USDT$/, '');
  return { ticker: symbol, name: cryptoNames[base] || base, category: 'cryptocurrency', venue: 'SmartExit Binance scanner universe', description: 'USDT quote currency.' };
}
function followUpOnly(text: string) {
  return /^(and|aur|iska|iski|what about|its|इसका|इसके|इसमें|और|इसकी|risk\??$|rsi\??$)/i.test(text.trim());
}
export function resolveSupportRequest(message: string, known: Set<string>, history: Array<{sender_role: string; content: string}>) {
  if (product.test(message)) return { asset: null, analysis: false, note: '' };
  let result = identify(message, known);
  const follow = /^(?:(?:and|aur|iska|iski|isme|uska|uski|what about|what is its|its|इसका|इसके|इसमें|और|इसकी)(?:\s|\?)|(?:risk|trend|momentum|rsi|macd|support|resistance|जोखिम|रुझान)[\s?]*$)/i.test(message.trim());
  if (!result && follow && !/\b[A-Z]{2,8}\b/.test(message.replace(/\b(RSI|MACD|EMA|ADX)\b/g,''))) {
    for (const turn of [...history].reverse()) {
      if (turn.sender_role !== 'USER' || turn.content === message) continue;
      result = identify(turn.content, known);
      if (result || product.test(turn.content) || (!followUpOnly(turn.content) && market.test(turn.content))) break;
    }
  }
  if (typeof result === 'string') return { asset: null, analysis: false, note: result };
  return { asset: result, analysis: !!result && (market.test(message) || follow || message.trim().split(/\s+/).length === 1),
    note: !result && market.test(message) ? 'No verified asset match. Ask briefly for the exact name, ticker and exchange. Do not guess an instrument or quote.' : '' };
}
