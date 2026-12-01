import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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

test('provider edit preserves blank-key credentials and supports explicit removal', () => {
  const route = fs.readFileSync(
    'app/api/admin/ai-providers/route.ts',
    'utf8',
  );
  const ui = fs.readFileSync(
    'app/admin/ai-control-center.tsx',
    'utf8',
  );

  assert.match(route, /removeApiKey: z\.boolean\(\)\.optional\(\)/);
  assert.match(route, /const hasNewKey = Boolean\(data\.apiKey\)/);
  assert.match(route, /const removeApiKey = data\.removeApiKey === true/);
  assert.match(route, /const encKey = removeApiKey/);
  assert.match(route, /current\.rows\[0\]!\.api_key_encrypted/);
  assert.match(route, /KEY_REMOVED/);

  assert.match(ui, /apiKey: ''/);
  assert.match(ui, /leave blank to keep existing/);
  assert.match(ui, /Remove existing API key/);
  assert.match(ui, /removeApiKey: false/);
});
