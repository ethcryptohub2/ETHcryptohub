import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (process.env.WORKERS_CI_BRANCH && (process.env.WORKERS_CI_BRANCH !== 'cloudflare-staging' ||
    process.env.WORKERS_CI_COMMIT_SHA !== commit)) throw Error('Unexpected checkout');
writeFileSync('cloudflare/revision.js', 'export const commit = ' + JSON.stringify(commit) + ';\n');
const existingNodeOptions = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
const shimUrl = pathToFileURL(path.resolve('cloudflare/win-symlink-shim.mjs')).href;
const winNodeOptions = process.platform === 'win32'
  ? `${existingNodeOptions}--import=${shimUrl}`.trim()
  : process.env.NODE_OPTIONS;

execFileSync('opennextjs-cloudflare build', {
  shell: true, stdio: 'inherit',
  env: {
    ...process.env,
    SMARTEXIT_WORKERS_BUILD: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    ...(winNodeOptions ? { NODE_OPTIONS: winNodeOptions } : {}),
  }
});
