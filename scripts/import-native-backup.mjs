import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { unzip } from '../server/archive.mjs';

// Drives the minister-only platform import endpoint. The archive never touches
// disk again and no credential is written to any file: the session cookie stays
// in this process, and the password is read from stdin or the environment.
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Keep these checks aligned with functions/native/import.mjs so an archive the
// server would reject fails locally before any chunk is uploaded.
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 2000;
const HEXADECIMAL = /^[a-f0-9]{64}$/;
const STORED_NAME = /^uploads\/[a-f0-9-]{36}\.[a-z0-9]{1,10}$/;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

export function readArchive(archive) {
  const files = unzip(Buffer.from(archive));
  let manifest;
  try {
    manifest = JSON.parse(files.get('manifest.json')?.toString('utf8') || '{}');
  } catch {
    throw Error('备份清单无法读取');
  }
  if (manifest?.format !== 'ustc-publicity-backup-v1' || !Array.isArray(manifest.attachments))
    throw Error('需要应用生成的完整 ZIP 备份；历史 JSON 导出不能替代');
  if (manifest.attachments.length > MAX_ATTACHMENTS) throw Error('备份附件数量超过导入上限');
  const database = files.get('database.sqlite');
  const databaseInfo = manifest.database;
  if (
    databaseInfo?.file !== 'database.sqlite' ||
    !HEXADECIMAL.test(databaseInfo.sha256 || '') ||
    !Number.isInteger(databaseInfo.bytes) ||
    databaseInfo.bytes < 1 ||
    databaseInfo.bytes > MAX_DATABASE_BYTES
  )
    throw Error('备份数据库清单不合法');
  if (
    !database ||
    databaseInfo.bytes !== database.length ||
    databaseInfo.sha256 !== digest(database)
  )
    throw Error('数据库备份摘要不符');
  if (!database.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER))
    throw Error('备份数据库不是有效的 SQLite 文件');
  const expected = new Set(['manifest.json', 'database.sqlite']);
  for (const item of manifest.attachments) {
    if (
      typeof item?.file !== 'string' ||
      !STORED_NAME.test(item.file) ||
      expected.has(item.file) ||
      !HEXADECIMAL.test(item.sha256 || '') ||
      !Number.isInteger(item.bytes) ||
      item.bytes < 1 ||
      item.bytes > MAX_ATTACHMENT_BYTES
    )
      throw Error('备份附件清单路径重复或不合法');
    const bytes = files.get(item.file);
    if (!bytes || item.bytes !== bytes.length || item.sha256 !== digest(bytes))
      throw Error('附件备份摘要不符：' + item.file);
    expected.add(item.file);
  }
  if (files.size !== expected.size || [...files.keys()].some((name) => !expected.has(name)))
    throw Error('备份含有清单以外文件');
  return { files, manifest, database };
}

export function createSiteCall({ base, prefix = '/functions/v1/app', cookie }) {
  const origin = base.replace(/\/+$/, '');
  return async (method, path, payload, extraHeaders = {}) => {
    const response = await fetch(origin + prefix + path, {
      method,
      headers: {
        origin,
        ...(cookie ? { cookie } : {}),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...extraHeaders,
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const type = response.headers.get('content-type') || '';
    const data = type.includes('json')
      ? await response.json()
      : Buffer.from(await response.arrayBuffer());
    if (!response.ok)
      throw Error(
        `${method} ${path} 返回 ${response.status}：${type.includes('json') ? data.error || JSON.stringify(data) : data.length + ' 字节'}`,
      );
    return data;
  };
}

export async function sessionCookie({ base, prefix = '/functions/v1/app', studentId, password }) {
  const origin = base.replace(/\/+$/, '');
  const response = await fetch(origin + prefix + '/api/web/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ studentId, password }),
  });
  const text = await response.text();
  if (!response.ok) throw Error(`登录失败（${response.status}）：${text.slice(0, 200)}`);
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
  if (!cookie) throw Error('登录成功但没有返回会话 Cookie');
  return cookie;
}

// Uploads every archive member as transport-sized parts, then asks the platform to
// replace the workspace in one fenced commit. Parts are content-addressed by the
// platform's own digest, so a failed run can simply be repeated. The commit
// re-reads and re-hashes every part server-side, so a successful result already
// proves each restored file matches the archive; the session that performed it is
// replaced along with the rest of the database.
export async function importBackup({ archive, call, progress = () => {} }) {
  const { files, manifest, database } = readArchive(archive);
  const limits = await call('GET', '/api/native/import');
  progress({ stage: 'limits', ...limits });
  const partBytes = limits.partBytes;
  const chunks = {};
  const upload = async (name, bytes) => {
    const parts = [];
    for (let offset = 0; offset < bytes.length; offset += partBytes) {
      const part = bytes.subarray(offset, offset + partBytes);
      const stored = await call('POST', '/api/native/import/parts', {
        data: Buffer.from(part).toString('base64'),
      });
      if (stored.size !== part.length || stored.sha256 !== digest(part))
        throw Error(`平台回传的导入分片摘要不符：${name} @${offset}`);
      parts.push({ key: stored.key, size: stored.size, sha256: stored.sha256 });
    }
    chunks[name] = parts;
    progress({ stage: 'file', name, bytes: bytes.length, parts: parts.length });
  };
  progress({ stage: 'begin', files: manifest.attachments.length + 1 });
  await upload('database.sqlite', database);
  for (const item of manifest.attachments) await upload(item.file, files.get(item.file));
  progress({ stage: 'commit', attachments: manifest.attachments.length });
  return await call('POST', '/api/native/import', { confirm: true, manifest, chunks });
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const args = {};
  for (let index = 2; index < process.argv.length; index++) {
    const name = process.argv[index];
    if (!name.startsWith('--'))
      throw Error(
        '用法：node scripts/import-native-backup.mjs --input <完整备份.zip> --base <站点地址> --confirm-overwrite [--api /functions/v1/app] (--cookie <会话Cookie> | --student-id <学号> --password-stdin)',
      );
    const key = name.slice(2);
    if (key === 'password-stdin' || key === 'confirm-overwrite') args[key] = true;
    else args[key] = process.argv[++index];
  }
  if (!args.input || !args.base) throw Error('需要 --input 与 --base');
  if (!args['confirm-overwrite'])
    throw Error('导入会整体覆盖目标工作区的现有数据，确认请加 --confirm-overwrite');
  const prefix = args.api || '/functions/v1/app';
  const password = args['password-stdin']
    ? readFileSync(0, 'utf8').trim()
    : process.env.PUBLICITY_PASSWORD || '';
  const cookie =
    args.cookie ||
    (args['student-id'] && password
      ? await sessionCookie({ base: args.base, prefix, studentId: args['student-id'], password })
      : '');
  if (!cookie) throw Error('需要 --cookie，或 --student-id 配合 --password-stdin');
  let uploaded = 0,
    total = 0;
  const report = await importBackup({
    archive: readFileSync(resolve(args.input)),
    call: createSiteCall({ base: args.base, prefix, cookie }),
    progress: (step) => {
      if (step.stage === 'limits')
        console.error(
          `目标工作区现有 用户 ${step.current.users}、任务 ${step.current.tasks}、附件 ${step.current.attachments}；分片 ${step.partBytes} 字节，结构版本 ${step.schemaVersion}`,
        );
      else if (step.stage === 'begin') total = step.files;
      else if (step.stage === 'file')
        console.error(
          `已上传 ${++uploaded}/${total}：${step.name}（${step.bytes} 字节，${step.parts} 片）`,
        );
      else if (step.stage === 'commit') console.error('分片上传完成，正在提交覆盖导入…');
    },
  });
  console.log(JSON.stringify(report, null, 2));
  console.error('导入已覆盖工作区；本次会话已失效，请用备份中的账号重新登录。');
}
