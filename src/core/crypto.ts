import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

function getEncryptionKey(): Buffer {
  const rawKey = process.env.ENCRYPTION_KEY || process.env.BETTER_AUTH_SECRET;
  if (!rawKey) {
    throw new Error('ENCRYPTION_KEY or BETTER_AUTH_SECRET must be set for token encryption');
  }
  return crypto.createHash('sha256').update(rawKey).digest();
}

/**
 * Encrypts sensitive strings (such as Meta Page Access Tokens) with AES-256-GCM.
 */
export function encryptSecret(plainText: string): string {
  if (!plainText) {
    return '';
  }
  if (plainText.startsWith(PREFIX)) {
    return plainText;
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts values produced by `encryptSecret`. Plaintext legacy values pass through unchanged.
 */
export function decryptSecret(value: string): string {
  if (!value) {
    return '';
  }
  if (!value.startsWith(PREFIX)) {
    return value;
  }

  const payload = value.slice(PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted secret payload');
  }

  const [ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivB64, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Returns a masked preview (e.g., "••••abcd") without exposing full credentials.
 */
export function maskSecret(plainText: string): string {
  if (!plainText) {
    return '';
  }
  if (plainText.length <= 4) {
    return '••••';
  }
  return `••••${plainText.slice(-4)}`;
}
