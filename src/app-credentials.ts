import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function credentialKey(value?: string): Buffer {
  if (!value) throw Object.assign(new Error('app_credentials_encryption_key_missing'), { statusCode: 503 });
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (key.length !== 32) throw Object.assign(new Error('app_credentials_encryption_key_invalid'), { statusCode: 503 });
  return key;
}

export function encryptCredentials(value: Record<string, string>, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function decryptCredentials(value: string, key: Buffer): Record<string, string> {
  const data = Buffer.from(value, 'base64');
  if (data.length < 29) throw new Error('invalid_encrypted_credentials');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')) as Record<string, string>;
}
