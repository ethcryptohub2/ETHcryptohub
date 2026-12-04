import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const directories = [
  'lib/exchanges',
  'lib',
  'lib/intelligence',
  'scripts',
];

const files = directories.flatMap(directory =>
  readdirSync(directory, { withFileTypes: true })
    .filter(entry =>
      entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => join(directory, entry.name))
).sort();

if (!files.length) {
  throw new Error('No regression tests found');
}

const inventoryOnly = process.argv.includes('--list');

if (inventoryOnly) {
  console.log(`Test files discovered: ${files.length}`);
  console.log('Execution mode: one isolated process per file');
  process.exit(0);
}

let passed = 0;
const failed = [];

for (const [index, file] of files.entries()) {
  console.log(`[${index + 1}/${files.length}] ${file}`);

  const needsTsx =
    /ai-.*batch\d+\.test\.mjs$/.test(file) ||
    /[\\/]ai-[^\\/]+\.test\.mjs$/.test(file) ||
    file.endsWith('binance-credential-route.test.mjs') ||
    file.endsWith('binance-live-recovery.test.mjs') ||
    file.endsWith('signal-guardian.test.mjs') ||
    file.endsWith('staging-scanner-evaluation.test.mjs');

  const args = [
    ...(needsTsx ? ['--import', 'tsx'] : []),
    '--test',
    '--test-concurrency=1',
    '--test-timeout=60000',
    '--test-reporter=tap',
    file,
  ];

  const env = { ...process.env };
  delete env.NODE_OPTIONS;

  const result = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env,
    timeout: 180000,
    windowsHide: true,
  });

  if (result.status === 0 && !result.error) {
    passed++;
  } else {
    failed.push(file);
    console.error(
      `FAIL: ${file}`,
      result.error?.code ?? result.status
    );
  }
}

console.log(`Passed files: ${passed}`);
console.log(`Failed files: ${failed.length}`);

for (const file of failed) {
  console.error(file);
}

process.exitCode = failed.length ? 1 : 0;