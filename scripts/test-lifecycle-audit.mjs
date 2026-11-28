import fs from 'node:fs';

const pass = fs.readFileSync('C:\\SmartExit-Staging-Backups\\libpq\\pgpass.conf', 'utf8').trim().split(':').pop();
process.env.SUPABASE_DB_HOST = 'aws-0-ap-southeast-2.pooler.supabase.com';
process.env.SUPABASE_DB_PORT = '5432';
process.env.SUPABASE_DB_NAME = 'postgres';
process.env.SUPABASE_DB_USER = 'postgres.ghecpkpaxbrvehquhzkr';
process.env.SUPABASE_DB_PASSWORD = pass;
process.env.SUPABASE_DB_REJECT_UNAUTHORIZED = 'false';

const { getTradeLifecycleAudit } = await import('../lib/trade-performance-analytics.ts');

const res = await getTradeLifecycleAudit({ dateFilter: 'ALL_TIME' });
console.log('Summary:', res.summary);
console.log('Total items:', res.total, 'Page items:', res.items.length);
if (res.items.length > 0) {
  const sample = res.items[0];
  console.log('Sample item:', { id: sample.id, symbol: sample.symbol, exitReason: sample.exitReason, eventsCount: sample.events.length });
  console.log('Sample events:', sample.events.map(e => ({ type: e.eventType, source: e.source, time: e.eventTime })));
}

process.exit(0);
