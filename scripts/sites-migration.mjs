// Read-only export and authenticated import into a NEW empty Site.
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, mkdir, copyFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { unzipSync } from 'fflate';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { openStore } from '../server/store.mjs';
const args = process.argv.slice(2),
  mode = args.shift();
const option = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const output = resolve(option('--out') || '.sites-runtime/migration');
if (mode === 'export') {
  await mkdir(output, { recursive: true });
  const backup = option('--backup');
  if (!backup || !args.includes('--backup'))
    throw Error('Specify --backup with a local legacy or Sites backup');
  const packed = unzipSync(await readFile(backup));
  const manifest = JSON.parse(Buffer.from(packed['manifest.json']).toString());
  const dbPath = join(output, 'snapshot.sqlite');
  if (manifest.format === 'ustc-publicity-backup-v1') {
    const bytes = packed[manifest.database.file];
    if (!bytes || hash(bytes) !== manifest.database.sha256)
      throw Error('Backup database checksum mismatch');
    await writeFile(dbPath, bytes, { flag: 'wx' });
  } else if (manifest.format === 'ustc-publicity-sites') {
    const bytes = packed[manifest.database.path];
    if (!bytes || hash(bytes) !== manifest.database.sha256)
      throw Error('Backup SQL checksum mismatch');
    const restored = new DatabaseSync(dbPath);
    restored.exec(Buffer.from(bytes).toString());
    restored.close();
  } else throw Error('Unsupported backup format');
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  const originalVersion = inspect.prepare('PRAGMA user_version').get().user_version;
  inspect.close();
  if (originalVersion > 28) throw Error('Backup schema is newer than this version');
  // Upgrade ONLY the extracted disposable snapshot; never the input archive/live DB.
  const upgraded = openStore(dbPath);
  upgraded.close();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  if (db.prepare('PRAGMA foreign_key_check').all().length)
    throw Error('Backup foreign keys invalid');
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'sites_*' AND name NOT GLOB 'assistant_material_chunks_fts*' ORDER BY name",
    )
    .all()
    .map(({ name }) => {
      const rows = db.prepare(`SELECT rowid,* FROM "${name}" ORDER BY rowid`).all(),
        columns = [
          'rowid',
          ...db
            .prepare(`PRAGMA table_info("${name}")`)
            .all()
            .map((column) => column.name),
        ];
      return { name, columns, rows: rows.map((row) => columns.map((column) => row[column])) };
    });
  const attachments = db.prepare('SELECT * FROM attachments ORDER BY id').all();
  db.close();
  const previews = [];
  for (const file of attachments) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(file.stored_name)) throw Error('Unsafe attachment name');
    const bytes = packed['uploads/' + file.stored_name];
    if (!bytes || bytes.length !== file.size || hash(bytes) !== file.sha256)
      throw Error('Backup attachment checksum mismatch');
    await mkdir(join(output, 'uploads'), { recursive: true });
    await writeFile(join(output, 'uploads', file.stored_name), bytes);
    if (['image/webp', 'image/gif'].includes(file.mime)) {
      const image = await loadImage(bytes);
      if (image.width * image.height > 40_000_000)
        throw Error('Image dimensions exceed migration limit');
      const scale = Math.min(1, 1400 / Math.max(image.width, image.height)),
        canvas = createCanvas(Math.ceil(image.width * scale), Math.ceil(image.height * scale)),
        ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = canvas.toBuffer('image/jpeg'),
        key = `previews/${file.created_by}/${file.sha256}/0`;
      await mkdir(join(output, key.slice(0, key.lastIndexOf('/'))), { recursive: true });
      await writeFile(join(output, key), jpeg);
      previews.push({ key, mime: 'image/jpeg', size: jpeg.length, sha256: hash(jpeg) });
    }
  }
  const data = {
    format: 'ustc-publicity-sites-import',
    schemaVersion: 28,
    tables,
    attachments,
    previews,
  };
  await writeFile(join(output, 'data.json'), JSON.stringify(data));
  console.log(
    'Read-only migration export verified. Records:',
    JSON.stringify(Object.fromEntries(tables.map((table) => [table.name, table.rows.length]))),
  );
} else if (mode === 'import') {
  const endpoint = new URL(option('--url'));
  if (
    endpoint.protocol !== 'https:' &&
    endpoint.hostname !== '127.0.0.1' &&
    endpoint.hostname !== 'localhost'
  )
    throw Error('Import requires HTTPS');
  const token = process.env.SITES_MIGRATION_KEY;
  if (!token || token.length < 32)
    throw Error('Set SITES_MIGRATION_KEY in the process environment');
  const bytes = await readFile(join(output, 'data.json')),
    data = JSON.parse(bytes),
    session = randomUUID();
  async function send(path, body, key) {
    const url = new URL('/api/sites/import/' + path, endpoint);
    url.searchParams.set('session', session);
    if (key) url.searchParams.set('key', key);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'Content-Type': path === 'file' ? 'application/octet-stream' : 'application/json',
      },
      body,
    });
    if (!response.ok)
      throw Error('Import failed: ' + response.status + ' ' + (await response.text()));
    return response.json();
  }
  const started = await send('start', bytes);
  if (started.digest !== hash(bytes)) throw Error('Import manifest digest mismatch');
  for (const file of [
    ...data.attachments.map((file) => ({ ...file, key: 'uploads/' + file.stored_name })),
    ...(data.previews || []),
  ]) {
    if (!/^(?:uploads\/[a-zA-Z0-9_.-]+|previews\/[a-f0-9-]{36}\/[a-f0-9]{64}\/0)$/.test(file.key))
      throw Error('Invalid migration file path');
    const content = await readFile(join(output, file.key));
    if (content.length !== file.size || hash(content) !== file.sha256)
      throw Error('Local import file changed');
    await send('file', content, file.key);
  }
  const result = await send('finish', JSON.stringify({ digest: started.digest }));
  console.log('New empty Site import committed:', JSON.stringify(result.counts));
} else
  throw Error(
    'Usage: node scripts/sites-migration.mjs export --backup <zip> --out <private directory>; or import --url <HTTPS Site> --out <same directory>',
  );
