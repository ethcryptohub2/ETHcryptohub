import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (process.env.WORKERS_CI_BRANCH && (process.env.WORKERS_CI_BRANCH !== 'cloudflare-staging' ||
    process.env.WORKERS_CI_COMMIT_SHA !== commit)) throw Error('Unexpected checkout');
writeFileSync('cloudflare/revision.js', 'export const commit = ' + JSON.stringify(commit) + ';\n');
execFileSync('opennextjs-cloudflare build', {
  shell: true, stdio: 'inherit',
  env: { ...process.env, SMARTEXIT_WORKERS_BUILD: '1', NEXT_TELEMETRY_DISABLED: '1' }
});
