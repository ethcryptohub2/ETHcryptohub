import test from 'node:test';
import assert from 'node:assert/strict';

process.env.AI_PROVIDER_ENCRYPTION_KEY =
  'synthetic-only-test-key-for-ai-provider-encryption';
const {
  encryptApiKey,
  decryptApiKey,
  keyLast4,
  maskApiKey,
} = await import('./ai/key-encryption.ts');

test('AI credentials are encrypted, authenticated, and masked', () => {
  const syntheticCredential = 'synthetic-provider-secret';
  const encrypted = encryptApiKey(syntheticCredential);
  assert.notEqual(encrypted, syntheticCredential);
  assert.equal(encrypted.includes(syntheticCredential), false);
  assert.equal(decryptApiKey(encrypted), syntheticCredential);
  assert.equal(keyLast4(syntheticCredential), 'cret');
  assert.equal(maskApiKey(syntheticCredential), '••••••••cret');
});

test('tampered AI credential ciphertext is rejected', () => {
  const encrypted = encryptApiKey('synthetic-provider-secret');
  const pieces = encrypted.split(':');
  assert.equal(pieces.length, 3);
  const tampered = `${pieces[0]}:${pieces[1]}:${pieces[2]}00`;
  assert.throws(() => decryptApiKey(tampered));
});
