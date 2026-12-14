import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Adaptive Protection admin mutation requires CSRF after Admin auth', async () => {
  const source = await fs.readFile(
    new URL('../app/api/admin/adaptive-protection/settings/route.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /guardedPost/);
  assert.match(source, /await requireAdmin\(\);[\s\S]*guardedPost\(request\)/);
});

test('Worker health admin mutation requires CSRF, while worker-secret auth remains supported', async () => {
  const source = await fs.readFile(
    new URL('../app/api/admin/worker-health/route.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /guardedPost/);
  assert.match(source, /authorization === 'admin'/);
  assert.match(source, /hasValidWorkerSecret\(request\)/);
});
