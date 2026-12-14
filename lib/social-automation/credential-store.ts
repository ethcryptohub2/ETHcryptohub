import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as db from '../db';
const query = db.authQuery ?? db.query;

const ALGORITHM = 'aes-256-gcm';

function encryptionKey(): Buffer {
  const value = process.env.SQUARE_CREDENTIAL_ENCRYPTION_KEY?.trim()
    || process.env.AI_PROVIDER_ENCRYPTION_KEY?.trim();
  if (!value || value.length < 32) {
    throw new Error('Server-side credential encryption key is not configured.');
  }
  return Buffer.from(value.slice(0, 32), 'utf8');
}

export function encryptSquareCredential(plaintext: string): string {
  if (!plaintext.trim()) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext.trim(), 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptSquareCredential(stored: string): string {
  if (!stored) return '';
  const [ivHex, tagHex, ciphertextHex] = stored.split(':');
  if (!ivHex || !tagHex || !ciphertextHex) throw new Error('Stored credential is invalid.');
  const decipher = createDecipheriv(ALGORITHM, encryptionKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]).toString('utf8');
}

export function maskSquareCredential(key: string): string {
  if (!key) return '(not configured)';
  if (key.length <= 9) return `${key.slice(0, 2)}...`;
  return `${key.slice(0, 5)}...${key.slice(-4)}`;
}

export async function getStoredSquareCredential(): Promise<string> {
  const result = await query<{ encrypted_key: string }>(
    'SELECT encrypted_key FROM public.square_credentials WHERE id = 1',
  );
  return decryptSquareCredential(result.rows[0]?.encrypted_key ?? '');
}
