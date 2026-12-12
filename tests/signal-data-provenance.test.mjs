import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBinanceExecutionProvider } from '../lib/notifications.ts';

test('only Binance-provenanced market data may create Binance execution signals', () => {
  assert.doesNotThrow(() => assertBinanceExecutionProvider('BINANCE'));
  assert.doesNotThrow(() => assertBinanceExecutionProvider(undefined));
  assert.throws(
    () => assertBinanceExecutionProvider('BYBIT_PUBLIC'),
    /non-Binance market data/,
  );
  assert.throws(
    () => assertBinanceExecutionProvider(''),
    /non-Binance market data/,
  );
});
