import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const VERSION = 'v1';

function encryptionKey(secret) {
  if (typeof secret !== 'string' || secret.length < 32)
    throw Error('小宣的凭据加密密钥尚未正确配置');
  return createHash('sha256').update(secret, 'utf8').digest();
}

export function encryptAssistantApiKey(value, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [
    VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptAssistantApiKey(value, secret) {
  const [version, encodedIv, encodedTag, encodedValue, extra] = String(value || '').split('.');
  if (version !== VERSION || !encodedIv || !encodedTag || !encodedValue || extra)
    throw Error('API Key 密文格式无效');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(secret),
    Buffer.from(encodedIv, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encodedValue, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
