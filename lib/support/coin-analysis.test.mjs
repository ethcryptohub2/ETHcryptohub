import test from 'node:test';
import assert from 'node:assert/strict';
import { extractRequestedSymbol, isCoinAnalysisRequest } from './coin-analysis.ts';

const known = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT']);

test('extracts pair, slash pair, and aliases', () => {
  assert.equal(extractRequestedSymbol('Analyze BTCUSDT please', known), 'BTCUSDT');
  assert.equal(extractRequestedSymbol('ETH/USDT trend?', known), 'ETHUSDT');
  assert.equal(extractRequestedSymbol('solana ka price kya hai', known), 'SOLUSDT');
  assert.equal(extractRequestedSymbol('How do I open the scanner page?', known), null);
});

test('coin analysis vs general support', () => {
  assert.equal(isCoinAnalysisRequest('Analyze BTCUSDT', 'BTCUSDT'), true);
  assert.equal(isCoinAnalysisRequest('BTCUSDT', 'BTCUSDT'), true);
  assert.equal(isCoinAnalysisRequest('How do I reset my password?', null), false);
  assert.equal(isCoinAnalysisRequest('Mera scanner status check karna hai bhai', null), false);
});
