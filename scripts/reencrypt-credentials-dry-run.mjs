/**
 * Dry-run-first encryption key verification & transactional re-encryption tool
 * for BINANCE_CREDENTIALS_KEY and AI_PROVIDER_ENCRYPTION_KEY.
 *
 * Usage:
 *   node scripts/reencrypt-credentials-dry-run.mjs --dry-run
 *   node scripts/reencrypt-credentials-dry-run.mjs --apply --confirm-staging
 *
 * Environment:
 *   - Reads .env.local (or process.env) and refuses to run against Production.
 *   - Never prints raw keys, ciphertexts, or decrypted secrets (only SHA-256 fingerprints & counts).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';

const PRODUCTION_REF = 'kafsdnzzjawikoavkhvm';
const STAGING_REF = 'ghecpkpaxbrvehquhzkr';
const HEX64 = /^[a-f0-9]{64}$/i;

function loadEnvFile(filePath = '.env.local') {
  const env = { ...process.env };
  if (!fs.existsSync(filePath)) return env;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (env[key] === undefined) {
      env[key] = match[2].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return env;
}

function sha256Fingerprint(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

function decryptBinance(value, hexKey) {
  const key = Buffer.from(hexKey, 'hex');
  if (!value.includes('.')) {
    const legacy = Buffer.from(value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, legacy.subarray(0, 12));
    decipher.setAuthTag(legacy.subarray(12, 28));
    return Buffer.concat([decipher.update(legacy.subarray(28)), decipher.final()]).toString('utf8');
  }
  const [nonceHex, tagHex, ciphertextHex] = value.split('.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonceHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]).toString('utf8');
}

function encryptBinance(plaintext, hexKey) {
  const key = Buffer.from(hexKey, 'hex');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${nonce.toString('hex')}.${cipher.getAuthTag().toString('hex')}.${ciphertext.toString('hex')}`;
}

function aiKeyBuffer(rawKey) {
  return Buffer.from(rawKey.slice(0, 32).padEnd(32, '0'), 'utf8');
}

function decryptAi(stored, rawKey) {
  const [ivHex, authTagHex, ciphertextHex] = stored.split(':');
  const decipher = createDecipheriv('aes-256-gcm', aiKeyBuffer(rawKey), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  return decipher.update(Buffer.from(ciphertextHex, 'hex')).toString('utf8') + decipher.final('utf8');
}

function encryptAi(plaintext, rawKey) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aiKeyBuffer(rawKey), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const confirmStaging = args.has('--confirm-staging');
  if (apply && !confirmStaging) {
    throw new Error('Refusing --apply without --confirm-staging.');
  }

  const env = loadEnvFile('.env.local');
  const dbUser = env.SUPABASE_DB_USER ?? '';
  if (dbUser.includes(PRODUCTION_REF) || !dbUser.includes(STAGING_REF)) {
    throw new Error(`Safety guard: DB user must target Staging (${STAGING_REF}), never Production (${PRODUCTION_REF}).`);
  }

  const oldBinanceKey = env.OLD_BINANCE_CREDENTIALS_KEY ?? env.BINANCE_CREDENTIALS_KEY ?? '';
  const newBinanceKey = env.NEW_BINANCE_CREDENTIALS_KEY ?? '';
  const oldAiKey = env.OLD_AI_PROVIDER_ENCRYPTION_KEY ?? env.AI_PROVIDER_ENCRYPTION_KEY ?? '';
  const newAiKey = env.NEW_AI_PROVIDER_ENCRYPTION_KEY ?? '';

  const report = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    targetProjectRef: STAGING_REF,
    binanceKeyConfigured: HEX64.test(oldBinanceKey),
    binanceKeyFingerprint: oldBinanceKey ? sha256Fingerprint(oldBinanceKey) : null,
    aiKeyConfigured: oldAiKey.length >= 32,
    aiKeyFingerprint: oldAiKey ? sha256Fingerprint(oldAiKey) : null,
    tables: {},
  };

  const ca = env.SUPABASE_DB_CA_CERT?.replace(/\\n/g, '\n');
  const pool = new pg.Pool({
    host: env.SUPABASE_DB_HOST,
    port: Number(env.SUPABASE_DB_PORT || 5432),
    database: env.SUPABASE_DB_NAME || 'postgres',
    user: env.SUPABASE_DB_USER,
    password: env.SUPABASE_DB_PASSWORD,
    ssl: ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: true },
  });

  const client = await pool.connect();
  try {
    const exRows = (await client.query(
      'SELECT user_id, exchange, environment, api_key_ciphertext, api_secret_ciphertext, passphrase_ciphertext FROM public.exchange_api_credentials'
    )).rows;
    const binRows = (await client.query(
      'SELECT user_id, environment, api_key_ciphertext, api_secret_ciphertext FROM public.binance_api_credentials'
    )).rows;
    const aiRows = (await client.query(
      "SELECT id, provider_name, api_key_encrypted FROM public.ai_provider_configs WHERE api_key_encrypted IS NOT NULL AND api_key_encrypted != ''"
    )).rows;
    const sqRows = (await client.query(
      "SELECT id, encrypted_key FROM public.square_credentials WHERE encrypted_key IS NOT NULL AND encrypted_key != ''"
    )).rows;

    report.tables = {
      exchange_api_credentials: { totalRows: exRows.length, decryptableWithLocalKey: 0 },
      binance_api_credentials: { totalRows: binRows.length, decryptableWithLocalKey: 0 },
      ai_provider_configs: { totalKeyedRows: aiRows.length, decryptableWithLocalKey: 0 },
      square_credentials: { totalKeyedRows: sqRows.length, decryptableWithLocalAiFallback: 0 },
    };

    if (HEX64.test(oldBinanceKey)) {
      for (const r of exRows) {
        try {
          decryptBinance(r.api_key_ciphertext, oldBinanceKey);
          decryptBinance(r.api_secret_ciphertext, oldBinanceKey);
          if (r.passphrase_ciphertext) decryptBinance(r.passphrase_ciphertext, oldBinanceKey);
          report.tables.exchange_api_credentials.decryptableWithLocalKey += 1;
        } catch { /* count remains unchanged */ }
      }
      for (const r of binRows) {
        try {
          decryptBinance(r.api_key_ciphertext, oldBinanceKey);
          decryptBinance(r.api_secret_ciphertext, oldBinanceKey);
          report.tables.binance_api_credentials.decryptableWithLocalKey += 1;
        } catch { /* count remains unchanged */ }
      }
    }

    if (oldAiKey.length >= 32) {
      for (const r of aiRows) {
        try {
          decryptAi(r.api_key_encrypted, oldAiKey);
          report.tables.ai_provider_configs.decryptableWithLocalKey += 1;
        } catch { /* count remains unchanged */ }
      }
      for (const r of sqRows) {
        try {
          decryptAi(r.encrypted_key, oldAiKey);
          report.tables.square_credentials.decryptableWithLocalAiFallback += 1;
        } catch { /* count remains unchanged */ }
      }
    }

    if (!apply) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (!HEX64.test(oldBinanceKey) || !HEX64.test(newBinanceKey)) {
      throw new Error('Both OLD_BINANCE_CREDENTIALS_KEY and NEW_BINANCE_CREDENTIALS_KEY (64 hex chars) are required for --apply.');
    }
    if (oldAiKey.length < 32 || newAiKey.length < 32) {
      throw new Error('Both OLD_AI_PROVIDER_ENCRYPTION_KEY and NEW_AI_PROVIDER_ENCRYPTION_KEY (>=32 chars) are required for --apply.');
    }
    if (report.tables.exchange_api_credentials.decryptableWithLocalKey !== exRows.length ||
        report.tables.binance_api_credentials.decryptableWithLocalKey !== binRows.length ||
        report.tables.ai_provider_configs.decryptableWithLocalKey !== aiRows.length) {
      throw new Error('Pre-flight decryption failed for one or more rows. Aborting before transaction.');
    }

    await client.query('BEGIN');
    for (const r of exRows) {
      const nextKey = encryptBinance(decryptBinance(r.api_key_ciphertext, oldBinanceKey), newBinanceKey);
      const nextSec = encryptBinance(decryptBinance(r.api_secret_ciphertext, oldBinanceKey), newBinanceKey);
      const nextPass = r.passphrase_ciphertext
        ? encryptBinance(decryptBinance(r.passphrase_ciphertext, oldBinanceKey), newBinanceKey)
        : null;
      await client.query(
        `UPDATE public.exchange_api_credentials
            SET api_key_ciphertext = $1, api_secret_ciphertext = $2, passphrase_ciphertext = $3, updated_at = NOW()
          WHERE user_id = $4 AND exchange = $5 AND environment = $6`,
        [nextKey, nextSec, nextPass, r.user_id, r.exchange, r.environment],
      );
    }
    for (const r of binRows) {
      const nextKey = encryptBinance(decryptBinance(r.api_key_ciphertext, oldBinanceKey), newBinanceKey);
      const nextSec = encryptBinance(decryptBinance(r.api_secret_ciphertext, oldBinanceKey), newBinanceKey);
      await client.query(
        `UPDATE public.binance_api_credentials
            SET api_key_ciphertext = $1, api_secret_ciphertext = $2, updated_at = NOW()
          WHERE user_id = $3 AND environment = $4`,
        [nextKey, nextSec, r.user_id, r.environment],
      );
    }
    for (const r of aiRows) {
      const nextEnc = encryptAi(decryptAi(r.api_key_encrypted, oldAiKey), newAiKey);
      await client.query(
        'UPDATE public.ai_provider_configs SET api_key_encrypted = $1, updated_at = NOW() WHERE id = $2',
        [nextEnc, r.id],
      );
    }
    await client.query('COMMIT');
    report.applied = true;
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
