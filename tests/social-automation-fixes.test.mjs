import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('Square preview passes saved templates and health counts reserved+published+unknown quota', () => {
  const preview = fs.readFileSync('app/api/admin/square/preview/route.ts', 'utf8');
  assert.match(preview, /s\.templates/);
  assert.match(preview, /item\.templates \?\? \{\}/);

  const health = fs.readFileSync('app/api/admin/square/health/route.ts', 'utf8');
  assert.match(health, /posts_reserved/);
  assert.match(health, /posts_published/);
  assert.match(health, /posts_unknown/);

  const widthMigration = fs.readFileSync(
    'supabase/migrations/202612020001_square_publishing_mode_width.sql',
    'utf8',
  );
  assert.match(widthMigration, /ALTER COLUMN publishing_mode TYPE VARCHAR\(32\)/);
});
