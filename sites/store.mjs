import { randomUUID } from 'node:crypto';
import { fail } from '../server/validation.mjs';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
export const afterCommit = (callback) => ({ __afterCommit: callback });
export function createStatements(db) {
  return { get: db.get.bind(db), all: db.all.bind(db), run: db.run.bind(db) };
}
export function prepare(db, sql) {
  return {
    get: (...args) => db.get(sql, ...args),
    all: (...args) => db.all(sql, ...args),
    run: (...args) => db.run(sql, ...args),
  };
}
const writesTable = (sql) =>
  /(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+["`\[]?([\w]+)/i.exec(sql)?.[1];
const readsTables = (sql) =>
  [...sql.matchAll(/(?:FROM|JOIN)\s+["`\[]?([\w]+)/gi)].map((match) => match[1]);

// D1 has no interactive BEGIN/COMMIT. Build one atomic batch and reject a
// stale read snapshot with a CHECK constraint inside that same transaction.
// This prevents two isolates from claiming the last slot or consuming one invite.
export class SitesStore {
  constructor(binding) {
    this.binding = binding.withSession?.('first-primary') || binding;
    this.version = null;
    this.pending = null;
  }
  async revision() {
    if (this.version === null)
      this.version = (
        await this.binding.prepare('SELECT revision FROM sites_revision WHERE id=1').first()
      ).revision;
    return this.version;
  }
  statement(sql, args) {
    return this.binding
      .prepare(sql)
      .bind(...args.map((value) => (typeof value === 'boolean' ? Number(value) : (value ?? null))));
  }
  async all(sql, ...args) {
    await this.revision();
    if (this.pending) {
      const changed = new Set(this.pending.map((item) => writesTable(item.sql)));
      const unsafe = readsTables(sql).find((table) => changed.has(table));
      if (unsafe)
        throw Error(`Read after a queued write to ${unsafe}: use afterCommit for response reads`);
    }
    return (await this.statement(sql, args).all()).results;
  }
  async get(sql, ...args) {
    return (await this.all(sql, ...args))[0];
  }
  async commit(operations) {
    if (!operations.length) return [];
    const revision = await this.revision();
    const token = id();
    try {
      const result = await this.binding.batch([
        this.statement(
          'INSERT INTO sites_write_guard (token,valid) SELECT ?,revision=? FROM sites_revision WHERE id=1',
          [token, revision],
        ),
        ...operations.map(({ sql, args }) => this.statement(sql, args)),
        this.statement('UPDATE sites_revision SET revision=revision+1 WHERE id=1', []),
        this.statement('DELETE FROM sites_write_guard WHERE token=?', [token]),
      ]);
      this.version = revision + 1;
      return result.slice(1, -2);
    } catch (error) {
      if (
        /CHECK constraint failed.*(?:valid|sites_write_guard)/i.test(
          String(error?.cause?.message || error?.message),
        )
      )
        fail(409, '数据刚刚被其他成员更新，请刷新后重试');
      throw error;
    }
  }
  async run(sql, ...args) {
    if (this.pending) {
      const result = { changes: undefined };
      this.pending.push({ sql, args, result });
      return result;
    }
    const [result] = await this.commit([{ sql, args }]);
    return { changes: result.meta.changes, lastInsertRowid: result.meta.last_row_id };
  }
  async transaction(callback) {
    if (this.pending) return callback();
    const operations = [];
    this.pending = operations;
    let output;
    try {
      output = await callback();
    } finally {
      this.pending = null;
    }
    const results = await this.commit(operations);
    operations.forEach((item, index) =>
      Object.assign(item.result, {
        changes: results[index].meta.changes,
        lastInsertRowid: results[index].meta.last_row_id,
      }),
    );
    return output?.__afterCommit ? output.__afterCommit() : output;
  }
}
export const transaction = (db, callback) => db.transaction(callback);
export async function record(db, task, user, action, detail) {
  await db.run(
    'INSERT INTO events (id,task_id,user_id,action,detail,created_at) VALUES (?,?,?,?,?,?)',
    id(),
    task,
    user,
    action,
    detail,
    now(),
  );
}
