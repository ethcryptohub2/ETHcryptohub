import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mapOfflineAdvisoryResponse } from '../app/api/admin/ai-providers/route.ts';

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

test('offline advisory response includes bounded signal and report mapping', () => {
  assert.match(route, /mapOfflineAdvisoryResponse/);
  assert.match(route, /signalReferences/);
  assert.match(route, /reportSections/);
  assert.match(route, /LIMIT 20/);
  assert.match(route, /LIMIT 100/);
  assert.doesNotMatch(
    route.slice(
      route.indexOf('async function loadOfflineAdvisory'),
      route.indexOf('/** POST — create a new provider config */'),
    ),
    /s\.payload|e\.payload|api_key|credential/,
  );
  assert.match(route, /to_regclass\('public\.square_post_queue'\)/);
  assert.match(route, /Square publishing/);
});

test('advisory response preserves signal references and incomplete source status', () => {
  const signalReferences = [{
    id: 'synthetic-signal-1',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    eventType: 'ENTRY_READY',
  }];
  const reportSections = [{
    name: 'Square publishing',
    status: 'INCOMPLETE',
    referenceCount: 0,
  }];

  assert.deepEqual(
    mapOfflineAdvisoryResponse({
      mode: 'OFFLINE',
      sampled: 1,
      findings: [],
      explanations: [],
      signalReferences,
      reportSections,
    }),
    {
      mode: 'OFFLINE',
      sampled: 1,
      findings: [],
      explanations: [],
      signalReferences,
      reportSections,
    },
  );
});