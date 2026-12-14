import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { NextRequest } from 'next/server';

const VALID_HEX_KEY = 'a'.repeat(64);

function compileTs(file, stubs = {}) {
  const filename = path.resolve(file);
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const delegate = mod.require.bind(mod);
  mod.require = (key) => {
    if (Object.hasOwn(stubs, key)) return stubs[key];
    if (key.endsWith('/lib/db') || key.endsWith('/db')) return stubs.DB;
    if (key.endsWith('/lib/auth') || key.endsWith('/auth')) return stubs.AUTH;
    if (key.endsWith('/lib/http') || key.endsWith('/http')) return stubs.HTTP;
    if (key.endsWith('/lib/email') || key.endsWith('/email')) return stubs.EMAIL;
    return delegate(key);
  };
  mod._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText,
    filename,
  );
  return mod.exports;
}

class MockAuthError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

class MockEmailError extends Error {}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of Object.keys(vars)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
}

function makeRoute({ role = 'admin', csrfValid = true, demoCount = 0, demoConfirmed = false, emailShouldFail = false } = {}) {
  const sentEmails = [];
  const route = compileTs('app/api/admin/configuration-wizard/route.ts', {
    AUTH: {
      AuthError: MockAuthError,
      requireAdmin: async () => {
        if (!role) throw new MockAuthError('Sign in is required.', 401);
        if (role !== 'admin') throw new MockAuthError('Admin access is required.', 403);
        return { id: 1, email: 'admin@ethcryptohub.com', role: 'admin' };
      },
    },
    DB: {
      authQuery: async () => ({ rows: [{ cnt: demoCount, confirmed: demoConfirmed }] }),
      query: async () => ({ rows: [{ cnt: demoCount, confirmed: demoConfirmed }] }),
    },
    HTTP: { validCsrf: () => csrfValid },
    EMAIL: {
      EmailDeliveryError: MockEmailError,
      sendEmailDirectly: async (to, subject, text) => {
        if (emailShouldFail) throw new MockEmailError('SMTP auth rejected');
        sentEmails.push({ to, subject, text });
      },
    },
  });
  return { route, sentEmails };
}

test('Configuration wizard enforces admin-only RBAC and CSRF', async () => {
  const unauth = makeRoute({ role: null });
  assert.equal((await unauth.route.GET()).status, 401);

  const customer = makeRoute({ role: 'user' });
  assert.equal((await customer.route.GET()).status, 403);

  const badCsrf = makeRoute({ role: 'admin', csrfValid: false });
  const postReq = new NextRequest('https://staging.example/api/admin/configuration-wizard', {
    method: 'POST',
    body: JSON.stringify({ action: 'verify_binance' }),
  });
  assert.equal((await badCsrf.route.POST(postReq)).status, 403);
});

test('Configuration wizard reports missing, invalid, and configured secret statuses without exposing secrets', async () => {
  const { route } = makeRoute({ demoCount: 0, demoConfirmed: false });

  await withEnv(
    {
      BINANCE_CREDENTIALS_KEY: undefined,
      GMAIL_USER: undefined,
      GMAIL_APP_PASSWORD: undefined,
      RESEND_API_KEY: undefined,
      MAIL_FROM: undefined,
      AI_GATEWAY_URL: undefined,
      AI_GATEWAY_API_KEY: undefined,
    },
    async () => {
      const res = await route.GET();
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.overallStatus, 'INCOMPLETE');
      assert.equal(body.data.binanceEncryption.status, 'NOT_CONFIGURED');
      assert.equal(body.data.binanceDemoCredentials.status, 'VERIFICATION_REQUIRED');
      assert.equal(body.data.emailDelivery.status, 'OPTIONAL');
      assert.equal(body.data.aiConfiguration.status, 'NOT_CONFIGURED');
    },
  );

  await withEnv({ BINANCE_CREDENTIALS_KEY: 'not-a-valid-hex-key' }, async () => {
    const res = await route.GET();
    const raw = await res.text();
    assert.ok(!raw.includes('not-a-valid-hex-key'), 'Secret value must never appear in response');
    const body = JSON.parse(raw);
    assert.equal(body.data.binanceEncryption.status, 'VERIFICATION_REQUIRED');
    assert.equal(body.data.binanceEncryption.keyBound, true);
    assert.equal(body.data.binanceEncryption.keyFormatValid, false);
  });

  const configured = makeRoute({ demoCount: 1, demoConfirmed: true });
  await withEnv(
    {
      BINANCE_CREDENTIALS_KEY: VALID_HEX_KEY,
      GMAIL_USER: 'ops@example.com',
      GMAIL_APP_PASSWORD: 'secret-app-password',
      AI_GATEWAY_URL: 'https://smartexit-ai-hub.vercel.app',
      AI_GATEWAY_API_KEY: 'seh_secret_key',
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'false',
    },
    async () => {
      const res = await configured.route.GET();
      const raw = await res.text();
      assert.ok(!raw.includes(VALID_HEX_KEY));
      assert.ok(!raw.includes('secret-app-password'));
      assert.ok(!raw.includes('seh_secret_key'));
      assert.ok(!raw.includes('ops@example.com'));
      const body = JSON.parse(raw);
      assert.equal(body.data.overallStatus, 'COMPLETE');
      assert.equal(body.data.binanceEncryption.status, 'CONFIGURED');
      assert.equal(body.data.binanceDemoCredentials.status, 'CONFIGURED');
      assert.equal(body.data.emailDelivery.status, 'CONFIGURED');
      assert.equal(body.data.emailDelivery.provider, 'GMAIL');
      assert.equal(body.data.aiConfiguration.status, 'CONFIGURED');
      assert.equal(body.data.safetyGates.paidAiCallsEnabled, false);
    },
  );
});

test('Binance credential encryption round-trips only with valid key', async () => {
  const creds = await import('../lib/binance-credentials.ts');
  await withEnv({ BINANCE_CREDENTIALS_KEY: undefined }, async () => {
    assert.equal(creds.isCredentialEncryptionConfigured(), false);
    assert.throws(() => creds.encryptCredential('demo-secret'));
  });
  await withEnv({ BINANCE_CREDENTIALS_KEY: VALID_HEX_KEY }, async () => {
    assert.equal(creds.isCredentialEncryptionConfigured(), true);
    const enc = creds.encryptCredential('demo-secret');
    assert.notEqual(enc, 'demo-secret');
    assert.equal(creds.decryptCredential(enc), 'demo-secret');
  });
});

test('Email test action handles unconfigured, failure, and success paths safely', async () => {
  const unconfigured = makeRoute();
  await withEnv({ GMAIL_USER: undefined, GMAIL_APP_PASSWORD: undefined, RESEND_API_KEY: undefined, MAIL_FROM: undefined }, async () => {
    const req = new NextRequest('https://staging.example/api/admin/configuration-wizard', {
      method: 'POST',
      body: JSON.stringify({ action: 'test_email' }),
    });
    assert.equal((await unconfigured.route.POST(req)).status, 400);
  });

  const failing = makeRoute({ emailShouldFail: true });
  await withEnv({ GMAIL_USER: 'ops@example.com', GMAIL_APP_PASSWORD: 'abcdefghijklmnop' }, async () => {
    const req = new NextRequest('https://staging.example/api/admin/configuration-wizard', {
      method: 'POST',
      body: JSON.stringify({ action: 'test_email' }),
    });
    assert.equal((await failing.route.POST(req)).status, 502);
  });

  const passing = makeRoute({ emailShouldFail: false });
  await withEnv({ GMAIL_USER: 'ops@example.com', GMAIL_APP_PASSWORD: 'abcdefghijklmnop' }, async () => {
    const req = new NextRequest('https://staging.example/api/admin/configuration-wizard', {
      method: 'POST',
      body: JSON.stringify({ action: 'test_email' }),
    });
    const res = await passing.route.POST(req);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider, 'GMAIL');
    assert.equal(passing.sentEmails.length, 1);
  });
});
