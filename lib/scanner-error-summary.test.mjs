import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeScannerError } from './scanner-error-summary.ts';

test('scanner error summaries redact credentials and bound log size', () => {
  const result = summarizeScannerError(
    new Error('connect postgres://user:secret@db.example/neondb failed; Bearer token-value API_KEY=private-value'),
  );

  assert.match(result, /postgres:\/\/\[REDACTED\]@db\.example\/neondb/);
  assert.match(result, /Bearer \[REDACTED\]/);
  assert.match(result, /API_KEY=\[REDACTED\]/);
  assert.doesNotMatch(result, /secret|token-value|private-value/);
  assert.equal(summarizeScannerError('x'.repeat(300)).length, 200);
});
