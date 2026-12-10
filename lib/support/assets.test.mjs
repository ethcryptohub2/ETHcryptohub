import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSupportRequest } from './assets.ts';
import { issuerSeries } from './reference-data.ts';

const symbols = new Set(['SOLUSDT','BTCUSDT','ETHUSDT','LINKUSDT','MEUSDT','FORUSDT']);
const identify = (text, previous=[]) => resolveSupportRequest(text,symbols,previous.map(content=>({sender_role:'USER',content})));
test('Hinglish SOXL request and both scripts of follow-up resolve to the leveraged ETF', () => {
  const question = 'Mujhe SOXL ka analysis krke dena';
  for (const result of [identify(question), identify('iska risk kya hai?', [question]), identify('इसकी कीमत?', [question])]) {
    assert.equal(result.asset?.ticker,'SOXL');
    assert.equal(result.analysis,true);
  }
});
test('exact aliases and ambiguous or unknown instruments', () => {
  for (const [q,symbol] of [['apple price','AAPL'],['gold trend','XAU/USD'],['EUR/USD','EUR/USD'],['chainlink analysis','LINKUSDT']]) assert.equal(identify(q).asset?.ticker,symbol);
  assert.match(identify('CAT analysis').note,/Caterpillar/);
  assert.equal(identify('analyze ZZZBAD for me',['SOXL']).asset,null);
  assert.equal(identify('How do I reset my password?',['BTC']).analysis,false);
});
test('issuer parser excludes other tickers and uses market close rather than NAV', () => {
  const rows=['SOXL','SOXS'].map(Ticker=>({Ticker,TradeDate:'12082026',MarketClosingPrice:32.65,Nav:32.66}));
  const json=JSON.stringify({props:{pageProps:{ssrData:{thirtyDayPricing:{SOXL:rows}}}}});
  assert.deepEqual(issuerSeries('<script id="__NEXT_DATA__" type="application/json">'+json+'</script>'),[{date:'2026-12-08',close:32.65}]);
});
