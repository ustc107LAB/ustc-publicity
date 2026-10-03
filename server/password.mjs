import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
const derive = promisify(scrypt);

// scrypt:<32 hex salt>:<128 hex key>  (16 byte salt, 64 byte key)
const SALT_HEX = /^[0-9a-f]{32}$/;
const KEY_HEX = /^[0-9a-f]{128}$/;
// Used to spend the same scrypt time when the stored row is unreadable, so a
// broken row is not a timing oracle for "this account exists".
const ABSENT_SALT = '0'.repeat(32);

export async function encodePassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, 64);
  return 'scrypt:' + salt + ':' + key.toString('hex');
}
export async function checkPassword(password, encoded) {
  const parts = String(encoded ?? '').split(':');
  const salt = parts[1];
  const hex = parts[2];
  // A legacy or corrupted row must read as "wrong password", never as a 500:
  // timingSafeEqual throws on a length mismatch and scrypt throws on a bad salt,
  // which previously surfaced as "服务暂不可用" and locked the user out for good.
  if (parts[0] !== 'scrypt' || !SALT_HEX.test(salt || '') || !KEY_HEX.test(hex || '')) {
    await derive(password, ABSENT_SALT, 64).catch(() => {});
    return false;
  }
  const key = await derive(password, salt, 64);
  return timingSafeEqual(key, Buffer.from(hex, 'hex'));
}
