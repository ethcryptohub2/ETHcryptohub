import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { Client } from 'pg';

const ref = 'ghecpkpaxbrvehquhzkr';
const version = '20261130060000';
const name = 'demo_reconciliation_symbol_identity';
const keyName = 'demo_reconciliation_symbol_identity_key';
const root = resolve(process.argv[2] ?? '.');
const apply = process.argv[3] === '--apply-ledger-only';

function protectLedger(rows) {
  const file = join(root, '.local-config-backups', `ledger-before-${version}-${Date.now()}.dpapi`);
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
    $protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)
    [IO.File]::WriteAllBytes($env:SMARTEXIT_LEDGER_BACKUP_PATH, $protected)
    $check = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:SMARTEXIT_LEDGER_BACKUP_PATH), $null, $scope)
    if ([Convert]::ToBase64String($check) -cne [Convert]::ToBase64String($bytes)) { exit 2 }
  `;
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    input: Buffer.from(JSON.stringify(rows)).toString('base64'),
    env: { ...process.env, SMARTEXIT_LEDGER_BACKUP_PATH: file },
    windowsHide: true, timeout: 10_000,
  });
  if (child.status !== 0) throw new Error('LEDGER_BACKUP_FAILED');
}

async function main() {
  const env = parseEnv(readFileSync(join(root, '.env.local'), 'utf8'));
  const host = 'aws-0-ap-southeast-2.pooler.supabase.com';
  if (env.NEXT_PUBLIC_SUPABASE_URL !== `https://${ref}.supabase.co` ||
      env.SUPABASE_DB_HOST !== host || env.SUPABASE_DB_USER !== `postgres.${ref}` ||
      env.SUPABASE_DB_NAME !== 'postgres' || !['5432', '6543'].includes(env.SUPABASE_DB_PORT) ||
      env.SUPABASE_DB_URL || env.DATABASE_URL) throw new Error('STAGING_IDENTITY_MISMATCH');
  const client = new Client({ host, user: env.SUPABASE_DB_USER, password: env.SUPABASE_DB_PASSWORD,
    database: 'postgres', port: Number(env.SUPABASE_DB_PORT),
    ssl: { ca: readFileSync(join(root, '.local-config-backups', 'staging-ca.crt')), servername: host, rejectUnauthorized: true },
    connectionTimeoutMillis: 8000 });
  await client.connect();
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    if (apply) await client.query('LOCK TABLE supabase_migrations.schema_migrations IN SHARE ROW EXCLUSIVE MODE');
    const { rows: constraints } = await client.query(`SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
      FROM pg_constraint WHERE conrelid = 'public.binance_demo_reconciliation_records'::regclass AND contype = 'u'`);
    if (constraints.filter((item) => item.conname === keyName && item.convalidated &&
        item.definition === 'UNIQUE (user_id, symbol, record_type, exchange_id)').length !== 1 ||
        constraints.some((item) => item.definition === 'UNIQUE (user_id, record_type, exchange_id)')) {
      throw new Error('SCHEMA_DOES_NOT_MATCH_MIGRATION');
    }
    const { rows } = await client.query('SELECT * FROM supabase_migrations.schema_migrations ORDER BY version');
    if (rows.some((row) => row.version !== version && (row.name === name ||
        row.statements?.some((sql) => sql.includes(keyName))))) throw new Error('ALTERNATE_LEDGER_ENTRY_FOUND');
    const existing = rows.find((row) => row.version === version);
    if (existing && existing.name !== name) throw new Error('VERSION_NAME_CONFLICT');
    if (apply && !existing) {
      protectLedger(rows);
      await client.query('INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ($1, $2)', [version, name]);
    }
    const result = await client.query('SELECT count(*)::int AS exact FROM supabase_migrations.schema_migrations WHERE version=$1 AND name=$2', [version, name]);
    if (apply && result.rows[0].exact !== 1) throw new Error('LEDGER_READBACK_FAILED');
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    console.log(JSON.stringify({ staging: true, schemaMatches: true, exactLedgerRows: result.rows[0].exact, ledgerUpdated: apply && !existing }));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  const label = error.code ?? error.message;
  console.error(/^[A-Z0-9_]+$/.test(label) ? label : 'LEDGER_REPAIR_FAILED');
  process.exitCode = 1;
});
