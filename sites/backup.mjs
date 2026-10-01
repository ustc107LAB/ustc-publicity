import { Zip, ZipPassThrough, strToU8 } from 'fflate';
import { createHash } from 'node:crypto';
const quote = (value) =>
  value === null
    ? 'NULL'
    : typeof value === 'number'
      ? String(value)
      : "'" + String(value).replaceAll("'", "''") + "'";
export function createBackupService(db, bucket) {
  async function download() {
    const revision = await db.revision();
    const tables = await db.all(
      "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'sites_*' AND name NOT GLOB 'd1_*' AND name NOT GLOB '_*' AND name NOT GLOB 'assistant_material_chunks_fts*' ORDER BY name",
    );
    const statements = ['PRAGMA foreign_keys=OFF;', 'BEGIN TRANSACTION;'];
    for (const table of tables) {
      statements.push(table.sql + ';');
      const rows = await db.all(`SELECT * FROM "${table.name}"`);
      for (const row of rows)
        statements.push(
          `INSERT INTO "${table.name}" (${Object.keys(row)
            .map((name) => '"' + name + '"')
            .join(',')}) VALUES (${Object.values(row).map(quote).join(',')});`,
        );
    }
    const attachments = await db.all('SELECT * FROM attachments ORDER BY id');
    const schema = await db.all(
      "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('index','trigger') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'sites_%' AND sql NOT LIKE '%assistant_material_chunks_fts%'",
    );
    statements.push(
      ...schema.map((item) => item.sql + ';'),
      'PRAGMA user_version=28;',
      'COMMIT;',
      'PRAGMA foreign_keys=ON;',
    );
    let resume,
      cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        void (async () => {
          const ready = async () => {
            if (cancelled) throw Error('备份下载已取消');
            if (controller.desiredSize <= 0)
              await new Promise((resolve) => {
                resume = resolve;
              });
            if (cancelled) throw Error('备份下载已取消');
          };
          try {
            const zip = new Zip((error, bytes, final) => {
              if (error) controller.error(error);
              else {
                controller.enqueue(bytes);
                if (final) controller.close();
              }
            });
            const add = (name, bytes) => {
              const entry = new ZipPassThrough(name);
              zip.add(entry);
              entry.push(bytes, true);
            };
            const sql = strToU8(statements.join('\n'));
            add('database.sql', sql);
            const manifest = {
              format: 'ustc-publicity-sites',
              version: 1,
              schemaVersion: 28,
              revision,
              createdAt: new Date().toISOString(),
              database: {
                path: 'database.sql',
                size: sql.length,
                sha256: createHash('sha256').update(sql).digest('hex'),
              },
              attachments: [],
            };
            for (const file of attachments) {
              await ready();
              const object = await bucket.get('uploads/' + file.stored_name);
              if (!object) throw Error('备份附件缺失');
              const bytes = new Uint8Array(await object.arrayBuffer());
              if (
                bytes.length !== file.size ||
                createHash('sha256').update(bytes).digest('hex') !== file.sha256
              )
                throw Error('备份附件校验失败');
              add('uploads/' + file.stored_name, bytes);
              manifest.attachments.push({ ...file, path: 'uploads/' + file.stored_name });
            }
            const latest = await db.binding
              .prepare('SELECT revision FROM sites_revision WHERE id=1')
              .first();
            if (latest.revision !== revision) throw Error('备份期间数据发生变化，请重新导出');
            await ready();
            add('manifest.json', strToU8(JSON.stringify(manifest, null, 2)));
            zip.end();
          } catch (error) {
            if (!cancelled) controller.error(error);
          }
        })();
      },
      pull() {
        if (resume) {
          const resolve = resume;
          resume = null;
          resolve();
        }
      },
      cancel() {
        cancelled = true;
        resume?.();
      },
    });
    return {
      __stream: stream,
      mime: 'application/zip',
      filename: 'ustc-publicity-sites-' + new Date().toISOString().replaceAll(':', '-') + '.zip',
    };
  }
  return { download };
}
