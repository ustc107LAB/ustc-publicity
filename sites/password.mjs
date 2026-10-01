import { scryptAsync } from '@noble/hashes/scrypt.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
const derive = (password, salt) =>
  scryptAsync(password, salt, { N: 16384, r: 8, p: 1, dkLen: 64, asyncTick: 10 });
export async function encodePassword(password) {
  const salt = randomBytes(16).toString('hex');
  return 'scrypt:' + salt + ':' + Buffer.from(await derive(password, salt)).toString('hex');
}
export async function checkPassword(password, encoded) {
  if (!/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/.test(encoded)) return false;
  const [, salt, hex] = encoded.split(':');
  return timingSafeEqual(Buffer.from(await derive(password, salt)), Buffer.from(hex, 'hex'));
}
