import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

let role = 'unauthenticated';
const queries = [];
class MockAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const originalLoad = Module._load;
Module._load = function loadSquareFixture(request, parent, isMain) {
  if (request.endsWith('/lib/auth')) {
    return {
      AuthError: MockAuthError,
      async requireAdmin() {
        if (role === 'unauthenticated') throw new MockAuthError(401, 'Authentication required.');
        if (role !== 'admin') throw new MockAuthError(403, 'Admin access required.');
        return { id: 17, role: 'admin' };
      },
    };
  }
  if (request.endsWith('/lib/db')) {
    return {
      async query(sql, values) {
        queries.push({ sql, values });
        if (sql.includes('square_settings')) {
          return { rows: [{ id: 1, publishing_mode: 'DRY_RUN', master_auto_trigger: false }] };
        }
        return { rows: [], rowCount: 1 };
      },
    };
  }
  if (request.endsWith('/lib/http')) return { validCsrf: () => true };
  return originalLoad.call(this, request, parent, isMain);
};

function loadRoute(relativePath) {
  const filename = fileURLToPath(new URL(relativePath, import.meta.url));
  const route = new Module(filename);
  route.filename = filename;
  route.paths = Module._nodeModulePaths(process.cwd());
  route._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return route.exports;
}

const settingsRoute = loadRoute('../app/api/admin/square/settings/route.ts');
const notificationsRoute = loadRoute('../app/api/admin/square/notifications/route.ts');
Module._load = originalLoad;

const validSettings = {
  masterAutoTrigger: false,
  emergencyStop: false,
  publishingMode: 'DRY_RUN',
  standardEnabled: true,
  highRiskEnabled: true,
  longEnabled: true,
  shortEnabled: true,
  chartAttachmentEnabled: true,
  arrowsEnabled: true,
  automaticCashtags: true,
  customHashtagsEnabled: true,
  customHashtags: ['#SmartExit'],
  watermarkText: 'ETHcryptohub',
  chartTheme: 'dark',
  chartTimeframe: '15m',
  candleCount: 80,
  imageWidth: 1080,
  imageHeight: 1080,
  chartFailureBehavior: 'TEXT_ONLY',
  maximumSignalAgeSeconds: 300,
  minimumIntervalSeconds: 20,
  dailyPostLimit: 100,
  dailyMediaLimit: 400,
  reserveFinalOutcomes: 10,
  eventToggles: {
    ENTRY_READY: true,
    ENTRY_TRIGGERED: true,
    TP1_HIT: true,
    TP2_HIT: true,
    TP3_HIT: true,
    SL_HIT: true,
    TRAILING_ACTIVATED: false,
    TRAILING_UPDATED: false,
    TRAILING_EXIT: false,
    SIGNAL_EXPIRED: false,
    SIGNAL_CANCELLED: true,
  },
  notificationPreferences: {
    publish_succeeded: true,
    publish_failed: true,
    quota_exhausted: true,
    worker_failed: true,
  },
  publishingSchedule: { enabled: false, daysOfWeek: [], startHour: 0, endHour: 24, timeZone: 'UTC' },
  templates: {},
};

test('Square Admin settings and notification APIs reject unauthenticated and customer requests', async () => {
  role = 'unauthenticated';
  assert.equal((await settingsRoute.GET()).status, 401);
  assert.equal((await notificationsRoute.GET()).status, 401);
  assert.equal((await settingsRoute.PUT({ json: async () => validSettings })).status, 401);

  role = 'user';
  assert.equal((await settingsRoute.GET()).status, 403);
  assert.equal((await notificationsRoute.GET()).status, 403);
  assert.equal((await settingsRoute.PUT({ json: async () => validSettings })).status, 403);
  assert.equal(queries.length, 0);
});

test('Admin Save & Apply persists notification preferences while retaining dry-run defaults', async () => {
  role = 'admin';
  queries.length = 0;
  const response = await settingsRoute.PUT({ json: async () => validSettings });
  assert.equal(response.status, 200);
  const saved = queries.find(({ sql }) => sql.includes('INSERT INTO public.square_settings'));
  assert.ok(saved);
  assert.match(saved.sql, /notification_preferences=EXCLUDED\.notification_preferences/);
  assert.deepEqual(saved.values[27], validSettings.notificationPreferences);
  assert.equal(saved.values[0], false);
  assert.equal(saved.values[2], 'DRY_RUN');

  const settings = await settingsRoute.GET();
  const notificationEvents = await notificationsRoute.GET();
  assert.equal(settings.status, 200);
  assert.equal(notificationEvents.status, 200);
});

test('Admin settings API cannot enable unverified trailing-event publishing', async () => {
  role = 'admin';
  queries.length = 0;
  const response = await settingsRoute.PUT({
    json: async () => ({
      ...validSettings,
      eventToggles: { ...validSettings.eventToggles, TRAILING_EXIT: true },
    }),
  });
  assert.equal(response.status, 422);
  assert.equal(queries.some(({ sql }) => sql.includes('INSERT INTO public.square_settings')), false);
});
