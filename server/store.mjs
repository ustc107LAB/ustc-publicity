import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { migrateStore } from './migrations/index.mjs';
import { materialBigrams } from './material-bigrams.mjs';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
const writeScopes = new AsyncLocalStorage();
const transactionDepth = new WeakMap();

// Validate the live session immediately before a write, including after an await.
// A transaction validates once: its synchronous body may intentionally change roles
// or revoke sessions. Background callbacks stop inheriting the guard after dispatch.
export async function withWriteGuard(db, guard, operation) {
  const scope = { db, guard, active: true };
  return writeScopes.run(scope, async () => {
    try {
      return await operation();
    } finally {
      scope.active = false;
    }
  });
}
function checkWriteGuard(db) {
  const scope = writeScopes.getStore();
  if (scope?.active && scope.db === db && !transactionDepth.get(db)) scope.guard();
}
// Preparing the same SQL on every call is pure overhead; keep one statement per
// connection and SQL string. The set of distinct statements is fixed by the routes.
const statementCaches = new WeakMap();
export function prepare(db, sql) {
  let cache = statementCaches.get(db);
  if (!cache) {
    cache = new Map();
    statementCaches.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}
export function createStatements(db) {
  return {
    get: (sql, ...args) => prepare(db, sql).get(...args),
    all: (sql, ...args) => prepare(db, sql).all(...args),
    run: (sql, ...args) => {
      checkWriteGuard(db);
      return prepare(db, sql).run(...args);
    },
  };
}
export function openStore(path) {
  const db = new DatabaseSync(path);
  try {
    db.function('publicity_bigrams', { deterministic: true }, materialBigrams);
    db.exec(`
    PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    -- Keep committed work durable on power loss. Reminder writes are batched
    -- in one transaction instead of reducing the durability of every write.
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','member')), created_at TEXT NOT NULL,
      student_id TEXT, nickname TEXT NOT NULL DEFAULT '', position TEXT NOT NULL DEFAULT '干事',
      status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('pending','approved','rejected','deleted')),
      access_role TEXT NOT NULL DEFAULT 'staff' CHECK(access_role IN ('minister','vice_minister','staff')),
      avatar_attachment_id TEXT REFERENCES attachments(id)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS credentials (
      username TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES users(id), password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_settings (
      setting_key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registration_reviews (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), reviewer_id TEXT NOT NULL REFERENCES users(id),
      decision TEXT NOT NULL CHECK(decision IN ('approved','rejected')), note TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      deadline TEXT NOT NULL, reference TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn'))
    );
    CREATE TABLE IF NOT EXISTS slots (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), name TEXT NOT NULL,
      capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 20), hours REAL NOT NULL CHECK(hours>0),
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES slots(id), user_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK(status IN ('active','submitted','revision','approved','withdrawn')),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      cancelled_by_task INTEGER NOT NULL DEFAULT 0 CHECK(cancelled_by_task IN (0,1)),
      cancelled_by_manager INTEGER NOT NULL DEFAULT 0 CHECK(cancelled_by_manager IN (0,1))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS unique_active_claim ON claims(slot_id,user_id) WHERE status!='withdrawn';
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY, claim_id TEXT NOT NULL REFERENCES claims(id), version INTEGER NOT NULL,
      note TEXT NOT NULL, link TEXT NOT NULL, hours REAL NOT NULL CHECK(hours>0), created_at TEXT NOT NULL,
      UNIQUE(claim_id,version)
    );
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY, stored_name TEXT NOT NULL UNIQUE, original_name TEXT NOT NULL,
      mime TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0), sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS task_attachments (
      task_id TEXT NOT NULL REFERENCES tasks(id), attachment_id TEXT NOT NULL REFERENCES attachments(id),
      position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 4), PRIMARY KEY(task_id,attachment_id),
      UNIQUE(task_id,position)
    );
    CREATE TABLE IF NOT EXISTS submission_attachments (
      submission_id TEXT NOT NULL REFERENCES submissions(id), attachment_id TEXT NOT NULL REFERENCES attachments(id),
      position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 4), PRIMARY KEY(submission_id,attachment_id),
      UNIQUE(submission_id,position)
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),
      user_id TEXT NOT NULL REFERENCES users(id), decision TEXT NOT NULL CHECK(decision IN ('approved','revision')),
      note TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_materials (
      id TEXT PRIMARY KEY, category TEXT NOT NULL CHECK(category IN ('requirement','example')),
      title TEXT NOT NULL, description TEXT NOT NULL, link TEXT NOT NULL,
      created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_material_attachments (
      work_material_id TEXT NOT NULL REFERENCES work_materials(id),
      attachment_id TEXT NOT NULL REFERENCES attachments(id),
      position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 4),
      PRIMARY KEY(work_material_id,attachment_id), UNIQUE(work_material_id,position)
    );
    CREATE TABLE IF NOT EXISTS assistant_conversations (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL,
      sources_json TEXT NOT NULL DEFAULT '[]', actions_json TEXT NOT NULL DEFAULT '[]',
      mode TEXT NOT NULL DEFAULT 'workspace' CHECK(mode IN ('workspace','general')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_provider_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      api_key_ciphertext TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_preferences (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      answer_style TEXT NOT NULL DEFAULT 'balanced' CHECK(answer_style IN ('concise','balanced','detailed','unlimited')),
      custom_instructions TEXT NOT NULL DEFAULT '',
      share_materials INTEGER NOT NULL DEFAULT 1 CHECK(share_materials IN (0,1)),
      share_live_data INTEGER NOT NULL DEFAULT 1 CHECK(share_live_data IN (0,1)),
      share_history INTEGER NOT NULL DEFAULT 1 CHECK(share_history IN (0,1)),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_conversation_memory (
      conversation_id TEXT PRIMARY KEY REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      summary TEXT NOT NULL, summarized_message_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_feedback (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rating TEXT NOT NULL CHECK(rating IN ('up','down')), reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, UNIQUE(message_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS assistant_followups (
      message_id TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
      position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 4), question TEXT NOT NULL,
      PRIMARY KEY(message_id,position)
    );
    CREATE TABLE IF NOT EXISTS assistant_usage (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      conversation_id TEXT REFERENCES assistant_conversations(id) ON DELETE SET NULL,
      model TEXT NOT NULL, prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL, status TEXT NOT NULL,
      provider_source TEXT NOT NULL DEFAULT 'personal' CHECK(provider_source IN ('personal','shared')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_material_files (
      attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
      material_id TEXT NOT NULL REFERENCES work_materials(id) ON DELETE CASCADE,
      sha256 TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('ready','unsupported','failed')),
      error TEXT NOT NULL DEFAULT '', indexed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_material_chunks (
      id TEXT PRIMARY KEY, material_id TEXT NOT NULL REFERENCES work_materials(id) ON DELETE CASCADE,
      attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
      source_name TEXT NOT NULL, location TEXT NOT NULL, content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id), user_id TEXT NOT NULL REFERENCES users(id),
      action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), task_id TEXT REFERENCES tasks(id),
      type TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE, read_at TEXT, created_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_slots_task ON slots(task_id);
    CREATE INDEX IF NOT EXISTS idx_claims_slot ON claims(slot_id);
    CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,read_at,created_at);
    CREATE INDEX IF NOT EXISTS idx_task_attachments_task ON task_attachments(task_id,position);
    CREATE INDEX IF NOT EXISTS idx_work_material_attachments_material ON work_material_attachments(work_material_id,position);
    CREATE INDEX IF NOT EXISTS idx_assistant_conversations_user ON assistant_conversations(user_id,updated_at,id);
    CREATE INDEX IF NOT EXISTS idx_assistant_messages_user ON assistant_messages(user_id,created_at,id);
    CREATE INDEX IF NOT EXISTS idx_assistant_usage_user ON assistant_usage(user_id,created_at,id);
    CREATE INDEX IF NOT EXISTS idx_assistant_chunks_material ON assistant_material_chunks(material_id,attachment_id);
  `);
    migrateStore(db, { transaction, id });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
// Nested calls use savepoints so a caught inner error cannot commit partial writes.
export function transaction(db, fn) {
  const depth = transactionDepth.get(db) || 0;
  checkWriteGuard(db);
  const savepoint = `publicity_nested_${depth}`;
  db.exec(depth ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  transactionDepth.set(db, depth + 1);
  try {
    const result = fn();
    if (result?.then) throw Error('Transaction callbacks must be synchronous');
    db.exec(depth ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
    return result;
  } catch (e) {
    try {
      db.exec(depth ? `ROLLBACK TO SAVEPOINT ${savepoint}` : 'ROLLBACK');
      if (depth) db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // A failed rollback must not hide the error that caused it.
    }
    throw e;
  } finally {
    transactionDepth.set(db, depth);
  }
}
export function record(db, task, user, action, detail) {
  checkWriteGuard(db);
  prepare(db, 'INSERT INTO events VALUES (?,?,?,?,?,?)').run(
    id(),
    task,
    user,
    action,
    detail,
    now(),
  );
}
export function seedDemo(db) {
  if (db.prepare('SELECT id FROM users LIMIT 1').get()) return;
  transaction(db, () => {
    for (const [key, name, role, accessRole, studentId, position] of [
      ['minister', '部长（演示）', 'admin', 'minister', 'DM00000001', '部长'],
      ['member-a', '林同学（演示）', 'member', 'vice_minister', 'DM00000002', '副部长'],
      ['member-b', '陈同学（演示）', 'member', 'staff', 'DM00000003', '干事'],
    ]) {
      db.prepare(
        'INSERT INTO users (id,name,role,created_at,student_id,nickname,position,status,access_role) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(
        key,
        name,
        role,
        now(),
        studentId,
        name.replace('（演示）', ''),
        position,
        'approved',
        accessRole,
      );
    }
    const rows = [
      [
        '迎新季 · 把第一份校园记忆留下来',
        '为学院迎新活动制作宣传内容。文案需包含活动信息和新生寄语；摄影请交付精选照片及原片链接；设计请提供可编辑源文件链接。',
        3,
        [
          ['推送文案', 1, 2],
          ['现场摄影', 2, 3],
          ['视觉设计', 1, 3],
        ],
      ],
      [
        '网络安全宣传周 · 科普推送',
        '围绕密码安全、钓鱼邮件与个人信息保护，完成一篇面向同学的科普推送。请注明事实来源并附排版预览。',
        6,
        [
          ['内容采编', 2, 3],
          ['推送排版', 1, 2],
        ],
      ],
      [
        '部门招新 · 宣传海报',
        '设计招新海报一张，包含部门介绍与报名入口占位。提交预览图及源文件链接，文案以最终确认版本为准。',
        8,
        [['海报设计', 1, 4]],
      ],
    ];
    for (const [title, description, days, slots] of rows) {
      const task = id();
      db.prepare(
        'INSERT INTO tasks (id,title,description,deadline,reference,created_by,created_at,status) VALUES (?,?,?,?,?,?,?,?)',
      ).run(
        task,
        title,
        description,
        new Date(Date.now() + days * 86400000).toISOString(),
        '',
        'minister',
        now(),
        'active',
      );
      slots.forEach(([name, capacity, hours]) =>
        db
          .prepare('INSERT INTO slots (id,task_id,name,capacity,hours) VALUES (?,?,?,?,?)')
          .run(id(), task, name, capacity, hours),
      );
      record(db, task, 'minister', '发布任务', '示例任务，仅用于体验');
    }
  });
}
