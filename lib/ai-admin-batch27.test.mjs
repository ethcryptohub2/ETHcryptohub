import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const route = fs.readFileSync(
  'app/api/admin/ai-providers/route.ts',
  'utf8',
);

const get = route.slice(
  route.indexOf('export async function GET()'),
  route.indexOf('async function loadOfflineAdvisory'),
);

const post = route.slice(
  route.indexOf('export async function POST('),
  route.indexOf('export async function PATCH('),
);

test('GET remains offline', () => {
  assert.match(get, /loadOfflineAdvisory\(\)/);
  assert.doesNotMatch(
    get,
    /decryptApiKey|buildRuntimeProvider/,
  );
});

test('manual advisory requires admin and CSRF', () => {
  const action = post.indexOf(
    "body.action === 'RUN_ADVISORY'",
  );

  const auth = post.indexOf('await requireAdmin()');
  const csrf = post.indexOf('await validCsrf(request)');

  assert.ok(action > 0);
  assert.ok(auth >= 0 && auth < action);
  assert.ok(csrf >= 0 && csrf < action);
});

test('external switch checked before key decryption', () => {
  const guard = post.indexOf(
    'if (!externalAiEnabled())',
  );

  const decrypt = post.indexOf('decryptApiKey(');

  assert.ok(guard >= 0);
  assert.ok(decrypt > guard);
});

test('manual advisory uses budgeted runtime', () => {
  assert.match(
    post,
    /createDatabaseAdvisorySupervisor\(providers\)/,
  );
  assert.match(post, /buildRuntimeProvider\(/);
});

test('explanations remain separate from findings', () => {
  assert.match(route, /findings: results\.flatMap/);
  assert.match(route, /explanations,/);
});

test('provider configuration query is bounded', () => {
  assert.match(post, /WHERE enabled = true/);
  assert.match(post, /LIMIT 10/);
});