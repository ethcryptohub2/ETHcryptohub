// Read-only, serial diagnostic for a trusted Node host. No credentials or order routes.
import { createCoverageScanner } from './coverage.mjs';
import { setTimeout as delay } from 'node:timers/promises';
const symbols = JSON.parse(process.argv[2]);
if (symbols.length !== 521 || new Set(symbols).size !== symbols.length) throw Error('Unexpected universe');
const scan = createCoverageScanner(async (url, init) => {
  await delay(150);
  return fetch(url, init);
});
const rows = [];
for (let i = 0; i < symbols.length; i += 2) {
  rows.push(...await scan(symbols.slice(i, i + 2)));
  if (rows.length % 50 === 0) console.log('Checked', rows.length);
}
const failed = rows.filter(r => !r.provider);
console.log(JSON.stringify({
  total: rows.length, fresh: rows.length - failed.length,
  intervals: [...new Set(rows.map(r => r.closed))],
  providers: Object.fromEntries(Object.entries(Object.groupBy(rows, r => r.provider)).map(([p, rs]) => [p, rs.length])),
  failed: failed.map(r => r.symbol)
}));
