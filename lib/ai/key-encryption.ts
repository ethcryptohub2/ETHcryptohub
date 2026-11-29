/**
 * AI Provider Key Encryption
 * AES-256-GCM via Node.js crypto module.
 * Keys encrypted at rest; never returned to browser in plaintext.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_ENV = process.env.AI_PROVIDER_ENCRYPTION_KEY ?? '';

function getEncryptionKey(): Buffer {
  if (!KEY_ENV || KEY_ENV.length < 32) {
    throw new Error('AI_PROVIDER_ENCRYPTION_KEY must be set and at least 32 characters');
  }
  // Use first 32 bytes of the key (pad/truncate)
  return Buffer.from(KEY_ENV.slice(0, 32).padEnd(32, '0'), 'utf8');
}

/** Encrypt plaintext API key — returns hex string "iv:authTag:ciphertext" */
export function encryptApiKey(plaintext: string): string {
  if (!plaintext) return '';
  const key = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/** Decrypt stored encrypted key — returns plaintext or throws */
export function decryptApiKey(stored: string): string {
  if (!stored) return '';
  const parts = stored.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted key format');
  const [ivHex, authTagHex, ciphertextHex] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivHex!, 'hex');
  const authTag = Buffer.from(authTagHex!, 'hex');
  const ciphertext = Buffer.from(ciphertextHex!, 'hex');
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  return decipher.update(ciphertext).toString('utf8') + decipher.final('utf8');
}

/** Mask key for display: show only last 4 chars */
export function maskApiKey(plaintext: string): string {
  if (!plaintext || plaintext.length < 4) return '••••';
  return `••••••••${plaintext.slice(-4)}`;
}

/** Extract last 4 chars from plaintext for storage */
export function keyLast4(plaintext: string): string {
  if (!plaintext) return '';
  return plaintext.slice(-4);
}
