// Local sandbox probe; no live qoder services or real accounts are contacted.
import * as core from '../.audit/native-sites-20261016/deno-verification-runtime.mjs';
import { createNativeTestClient } from '../test/native-test-client.mjs';
import { sqliteAsset } from './native-sqlite-asset.mjs';

const client = createNativeTestClient(),
  objects = new Map();
objects.set(
  sqliteAsset.key,
  Uint8Array.from(atob(sqliteAsset.base64), (c) => c.charCodeAt(0)),
);
client.storage = {
  from() {
    return {
      async upload(key, bytes) {
        objects.set(key, new Uint8Array(bytes));
        return { error: null };
      },
      async download(key) {
        return objects.has(key)
          ? { data: new Blob([objects.get(key)]), error: null }
          : { error: { code: 'missing' } };
      },
      async remove(keys) {
        for (const key of keys) objects.delete(key);
        return { error: null };
      },
    };
  },
};
const origin = 'https://native-sandbox.example';
const values = {
  SUPABASE_URL: 'https://platform-sandbox.example',
  SUPABASE_ANON_KEY: 'fixture-only',
  SETUP_CODE: 'fixture-setup-at-least-32-characters-long',
  INVITE_CODE: 'fixture-invite-code-at-least-16',
  ASSISTANT_CREDENTIAL_KEY: 'fixture-credential-key-at-least-32-characters',
  PUBLIC_ORIGINS: origin,
  NATIVE_INITIALIZE_EMPTY: 'true',
};
const handler = core.handlerFromEnvironment(
  (name) => values[name],
  () => client,
);
let cookie;
async function call(path, method = 'GET', data) {
  const response = await handler(
    new Request(origin + '/functions/v1/app' + path, {
      method,
      headers: {
        origin,
        'content-type': 'application/json',
        'x-instance-id': '01a120b2-b1bb-7c04-be78-60afc3b59c27',
        ...(cookie ? { cookie } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    }),
  );
  if (response.status !== 200)
    throw Error(
      'Sandbox request failed: ' + path + ' ' + response.status + ' ' + (await response.text()),
    );
  if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  return response;
}
await (await call('/api/config')).json();
await (
  await call('/api/web/setup', 'POST', {
    setupCode: values.SETUP_CODE,
    studentId: 'PB26000001',
    name: '沙箱部长',
    nickname: '部长',
    position: '部长',
    password: 'sandbox-password-123',
    passwordConfirm: 'sandbox-password-123',
  })
).json();
const tasks = await (await call('/api/tasks')).json();
if (!Array.isArray(tasks.items || tasks)) throw Error('Native task list is not preserved');
const backup = await call('/api/admin/backups/latest');
const backupBytes = (await backup.arrayBuffer()).byteLength;
if (backupBytes < 1000) throw Error('Complete backup missing');
// Document rendering downloads its large PDF/font assets from platform Storage;
// the Node document suite covers those paths without a live binding.

const permissions = {};
for (const name of ['read', 'write', 'net', 'env', 'ffi'])
  permissions[name] = (await Deno.permissions.query({ name })).state;
if (Object.values(permissions).some((state) => state !== 'denied'))
  throw Error('Sandbox permissions were unexpectedly granted');
console.log(
  JSON.stringify({
    ok: true,
    environment: 'local-deno-with-platform-fixtures',
    platformVerified: false,
    deno: Deno.version.deno,
    permissions,
    productionEntry: true,
    demo: false,
    backupBytes,
    independentBackend: false,
  }),
);
