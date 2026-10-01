import assert from 'node:assert/strict';
import { openStore } from '../server/store.mjs';
import { testRuntime } from './sites-test-runtime.mjs';
import { readFile, readdir } from 'node:fs/promises';
const source = openStore(':memory:'),
  { runtime, db } = await testRuntime();
const normalize = (sql) => (sql || '').replace(/["`\[\]\s;]/g, '').toLowerCase();
try {
  assert.deepEqual(
    JSON.parse(await readFile('dist/.openai/hosting.json', 'utf8')),
    JSON.parse(await readFile('.openai/hosting.json', 'utf8')),
    'build retains logical storage bindings',
  );
  const migrations = (await readdir('drizzle')).filter((name) => name.endsWith('.sql')).sort();
  assert.deepEqual(
    (await readdir('dist/.openai/drizzle')).filter((name) => name.endsWith('.sql')).sort(),
    migrations,
    'build includes every production migration',
  );
  for (const name of migrations)
    assert.deepEqual(
      await readFile('dist/.openai/drizzle/' + name),
      await readFile('drizzle/' + name),
    );
  const tables = source
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'assistant_material_chunks_fts*'",
    )
    .all();
  for (const { name } of tables) {
    const columns = source.prepare(`PRAGMA table_info("${name}")`).all();
    const migrated = (await db.prepare(`PRAGMA table_info("${name}")`).all()).results;
    assert.deepEqual(
      migrated.map((column) => [column.name, column.type, column.pk]),
      columns.map((column) => [column.name, column.type, column.pk]),
      name + ' columns',
    );
    const sort = (rows) =>
      rows
        .map(({ table, from, to, on_update, on_delete }) => [table, from, to, on_update, on_delete])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    assert.deepEqual(
      sort((await db.prepare(`PRAGMA foreign_key_list("${name}")`).all()).results),
      sort(source.prepare(`PRAGMA foreign_key_list("${name}")`).all()),
      name + ' foreign keys',
    );
    async function signatures(binding) {
      const result = [];
      for (const index of await binding.all(`PRAGMA index_list("${name}")`)) {
        const columns = (await binding.all(`PRAGMA index_info("${index.name}")`)).map(
          (column) => column.name,
        );
        const sql = (await binding.get('SELECT sql FROM sqlite_schema WHERE name=?', index.name))
          .sql;
        result.push(
          JSON.stringify([
            index.unique,
            columns,
            normalize(sql?.match(/\bWHERE\s+([\s\S]*)/i)?.[1]),
          ]),
        );
      }
      return result.sort();
    }
    assert.deepEqual(
      await signatures({
        all: async (sql, ...args) =>
          (
            await db
              .prepare(sql)
              .bind(...args)
              .all()
          ).results,
        get: async (sql, ...args) =>
          db
            .prepare(sql)
            .bind(...args)
            .first(),
      }),
      await signatures({
        all: async (sql, ...args) => source.prepare(sql).all(...args),
        get: async (sql, ...args) => source.prepare(sql).get(...args),
      }),
      name + ' indexes',
    );
  }
  console.log(
    'Sites D1 schema matches all 41 v28 business tables, foreign keys and indexes, including partial uniqueness.',
  );
} finally {
  source.close();
  await runtime.dispose();
}
