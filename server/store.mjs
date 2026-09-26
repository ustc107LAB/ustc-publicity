import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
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
    run: (sql, ...args) => prepare(db, sql).run(...args),
  };
}
export function openStore(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
    PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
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
    // Versioned migrations tracked by PRAGMA user_version. Step 1 keeps its column
    // guards so databases created before versioning re-run it harmlessly once;
    // append new steps as `if (schemaVersion < 2) { ... }` and so on.
    const schemaVersion = db.prepare('PRAGMA user_version').get().user_version;
    if (schemaVersion < 1) {
      // Migrate local databases created before account applications were added.
      let userColumns = db
        .prepare('PRAGMA table_info(users)')
        .all()
        .map((column) => column.name);
      if (!userColumns.includes('student_id'))
        db.exec('ALTER TABLE users ADD COLUMN student_id TEXT');
      if (!userColumns.includes('nickname'))
        db.exec("ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
      if (!userColumns.includes('position'))
        db.exec("ALTER TABLE users ADD COLUMN position TEXT NOT NULL DEFAULT '干事'");
      if (!userColumns.includes('status'))
        db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'");
      if (!userColumns.includes('access_role'))
        db.exec(
          "ALTER TABLE users ADD COLUMN access_role TEXT NOT NULL DEFAULT 'staff' CHECK(access_role IN ('minister','vice_minister','staff'))",
        );
      if (!userColumns.includes('avatar_attachment_id'))
        db.exec(
          'ALTER TABLE users ADD COLUMN avatar_attachment_id TEXT REFERENCES attachments(id)',
        );
      if (userColumns.includes('openid')) {
        db.exec('PRAGMA foreign_keys=OFF');
        try {
          db.exec('BEGIN IMMEDIATE');
          db.exec(`
        CREATE TABLE users_rebuilt (
          id TEXT PRIMARY KEY, name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('admin','member')), created_at TEXT NOT NULL,
          student_id TEXT, nickname TEXT NOT NULL DEFAULT '', position TEXT NOT NULL DEFAULT '干事',
          status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('pending','approved','rejected','deleted')),
          access_role TEXT NOT NULL DEFAULT 'staff' CHECK(access_role IN ('minister','vice_minister','staff')),
          avatar_attachment_id TEXT REFERENCES attachments(id)
        );
        INSERT INTO users_rebuilt (id,name,role,created_at,student_id,nickname,position,status,access_role,avatar_attachment_id)
          SELECT id,name,role,created_at,student_id,nickname,position,status,access_role,avatar_attachment_id FROM users;
        DROP TABLE users;
        ALTER TABLE users_rebuilt RENAME TO users;
      `);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        } finally {
          db.exec('PRAGMA foreign_keys=ON');
        }
        userColumns = db
          .prepare('PRAGMA table_info(users)')
          .all()
          .map((column) => column.name);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_users_status ON users(status)');
      db.prepare(
        "UPDATE users SET nickname=CASE WHEN nickname IS NULL OR nickname='' THEN name ELSE nickname END, position=CASE WHEN role='admin' OR position='主席' THEN '部长' WHEN position='副主席' THEN '副部长' WHEN position IS NULL OR position='' THEN '干事' ELSE position END, status=CASE WHEN status IS NULL OR status='' THEN 'approved' ELSE status END, access_role=CASE WHEN role='admin' THEN 'minister' WHEN access_role IS NULL OR access_role='' THEN 'staff' ELSE access_role END",
      ).run();
      const legacyUsers = db
        .prepare("SELECT id FROM users WHERE student_id IS NULL OR student_id='' ORDER BY rowid")
        .all();
      const usedStudentIds = new Set(
        db
          .prepare("SELECT student_id FROM users WHERE student_id IS NOT NULL AND student_id!=''")
          .all()
          .map((row) => row.student_id),
      );
      legacyUsers.forEach((user, index) => {
        let suffix = String(index + 1).padStart(8, '0'),
          candidate = 'LG' + suffix;
        while (usedStudentIds.has(candidate)) {
          suffix = String(Number(suffix) + 1).padStart(8, '0');
          candidate = 'LG' + suffix;
        }
        usedStudentIds.add(candidate);
        db.prepare('UPDATE users SET student_id=? WHERE id=?').run(candidate, user.id);
      });
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS users_student_id_uq ON users(student_id) WHERE student_id IS NOT NULL AND student_id!=''",
      );
      // Keep existing local databases usable after adding optional metadata columns.
      const taskColumns = db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((column) => column.name);
      if (!taskColumns.includes('status'))
        db.exec(
          "ALTER TABLE tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn'))",
        );
      db.prepare("UPDATE tasks SET status='active' WHERE status IS NULL OR status='' ").run();
      const slotColumns = db
        .prepare('PRAGMA table_info(slots)')
        .all()
        .map((column) => column.name);
      if (!slotColumns.includes('deleted_at'))
        db.exec('ALTER TABLE slots ADD COLUMN deleted_at TEXT');
      const claimColumns = db
        .prepare('PRAGMA table_info(claims)')
        .all()
        .map((column) => column.name);
      if (!claimColumns.includes('cancelled_by_task'))
        db.exec(
          'ALTER TABLE claims ADD COLUMN cancelled_by_task INTEGER NOT NULL DEFAULT 0 CHECK(cancelled_by_task IN (0,1))',
        );
      if (!claimColumns.includes('cancelled_by_manager'))
        db.exec(
          'ALTER TABLE claims ADD COLUMN cancelled_by_manager INTEGER NOT NULL DEFAULT 0 CHECK(cancelled_by_manager IN (0,1))',
        );
      const submissionColumns = db
        .prepare('PRAGMA table_info(submissions)')
        .all()
        .map((column) => column.name);
      if (!submissionColumns.includes('attachment_id'))
        db.exec('ALTER TABLE submissions ADD COLUMN attachment_id TEXT REFERENCES attachments(id)');
      const notificationColumns = db
        .prepare('PRAGMA table_info(notifications)')
        .all()
        .map((column) => column.name);
      if (!notificationColumns.includes('deleted_at'))
        db.exec('ALTER TABLE notifications ADD COLUMN deleted_at TEXT');
      db.exec('PRAGMA user_version = 1');
    }
    if (schemaVersion < 2) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS task_attachments (
        task_id TEXT NOT NULL REFERENCES tasks(id), attachment_id TEXT NOT NULL REFERENCES attachments(id),
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 4), PRIMARY KEY(task_id,attachment_id),
        UNIQUE(task_id,position)
      );
      CREATE INDEX IF NOT EXISTS idx_task_attachments_task ON task_attachments(task_id,position);
      PRAGMA user_version = 2;
    `);
    }
    if (schemaVersion < 3) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_messages (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL,
        sources_json TEXT NOT NULL DEFAULT '[]', actions_json TEXT NOT NULL DEFAULT '[]',
        mode TEXT NOT NULL DEFAULT 'workspace' CHECK(mode IN ('workspace','general')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_messages_user
        ON assistant_messages(user_id,created_at,id);
      PRAGMA user_version = 3;
    `);
    }
    if (schemaVersion < 4) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
        CREATE TABLE IF NOT EXISTS assistant_conversations (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS assistant_provider_settings (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          api_key_ciphertext TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
        const messageColumns = db
          .prepare('PRAGMA table_info(assistant_messages)')
          .all()
          .map((column) => column.name);
        if (!messageColumns.includes('conversation_id')) {
          db.exec(`
          CREATE TABLE assistant_messages_v4 (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL,
            sources_json TEXT NOT NULL DEFAULT '[]', actions_json TEXT NOT NULL DEFAULT '[]',
            mode TEXT NOT NULL DEFAULT 'workspace' CHECK(mode IN ('workspace','general')),
            created_at TEXT NOT NULL
          );
        `);
          const owners = db
            .prepare(
              `SELECT user_id,MIN(created_at) AS created_at,MAX(created_at) AS updated_at
             FROM assistant_messages GROUP BY user_id`,
            )
            .all();
          for (const owner of owners) {
            const conversationId = id();
            const firstQuestion = db
              .prepare(
                `SELECT content FROM assistant_messages
               WHERE user_id=? AND role='user' ORDER BY created_at,rowid LIMIT 1`,
              )
              .get(owner.user_id)?.content;
            db.prepare('INSERT INTO assistant_conversations VALUES (?,?,?,?,?)').run(
              conversationId,
              owner.user_id,
              String(firstQuestion || '历史对话').slice(0, 40),
              owner.created_at,
              owner.updated_at,
            );
            db.prepare(
              `INSERT INTO assistant_messages_v4
              (id,conversation_id,user_id,role,content,sources_json,actions_json,mode,created_at)
             SELECT id,?,user_id,role,content,sources_json,actions_json,mode,created_at
             FROM assistant_messages WHERE user_id=? ORDER BY created_at,rowid`,
            ).run(conversationId, owner.user_id);
          }
          db.exec(
            'DROP TABLE assistant_messages; ALTER TABLE assistant_messages_v4 RENAME TO assistant_messages;',
          );
        }
        db.exec(`
        CREATE INDEX IF NOT EXISTS idx_assistant_conversations_user
          ON assistant_conversations(user_id,updated_at,id);
        CREATE INDEX IF NOT EXISTS idx_assistant_messages_user
          ON assistant_messages(user_id,created_at,id);
        CREATE INDEX IF NOT EXISTS idx_assistant_messages_conversation
          ON assistant_messages(conversation_id,created_at,id);
        PRAGMA user_version = 4;
      `);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    if (schemaVersion < 5) {
      db.exec(`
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
        total_tokens INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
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
      CREATE INDEX IF NOT EXISTS idx_assistant_usage_user
        ON assistant_usage(user_id,created_at,id);
      CREATE INDEX IF NOT EXISTS idx_assistant_chunks_material
        ON assistant_material_chunks(material_id,attachment_id);
      PRAGMA user_version = 5;
    `);
    }
    if (schemaVersion < 6) {
      const usageColumns = db.prepare('PRAGMA table_info(assistant_usage)').all();
      if (!usageColumns.some((column) => column.name === 'provider_source'))
        db.exec(
          "ALTER TABLE assistant_usage ADD COLUMN provider_source TEXT NOT NULL DEFAULT 'personal' CHECK(provider_source IN ('personal','shared'))",
        );
      db.exec(`
      PRAGMA user_version = 6;
    `);
    }
    if (schemaVersion < 7) {
      db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS assistant_material_chunks_fts USING fts5(
        content,source_name,location,
        content='assistant_material_chunks',content_rowid='rowid',tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS assistant_material_chunks_ai AFTER INSERT ON assistant_material_chunks BEGIN
        INSERT INTO assistant_material_chunks_fts(rowid,content,source_name,location)
        VALUES (new.rowid,new.content,new.source_name,new.location);
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_material_chunks_ad AFTER DELETE ON assistant_material_chunks BEGIN
        INSERT INTO assistant_material_chunks_fts(assistant_material_chunks_fts,rowid,content,source_name,location)
        VALUES ('delete',old.rowid,old.content,old.source_name,old.location);
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_material_chunks_au AFTER UPDATE ON assistant_material_chunks BEGIN
        INSERT INTO assistant_material_chunks_fts(assistant_material_chunks_fts,rowid,content,source_name,location)
        VALUES ('delete',old.rowid,old.content,old.source_name,old.location);
        INSERT INTO assistant_material_chunks_fts(rowid,content,source_name,location)
        VALUES (new.rowid,new.content,new.source_name,new.location);
      END;
      INSERT INTO assistant_material_chunks_fts(assistant_material_chunks_fts) VALUES ('rebuild');
      PRAGMA user_version = 7;
    `);
    }
    if (schemaVersion < 8) {
      transaction(db, () => {
        const addColumn = (table, name, definition) => {
          if (
            !db
              .prepare(`PRAGMA table_info(${table})`)
              .all()
              .some((column) => column.name === name)
          )
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        };
        addColumn('work_materials', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
        addColumn('work_materials', 'audience', "TEXT NOT NULL DEFAULT ''");
        addColumn('notifications', 'claim_id', 'TEXT');
        addColumn('notifications', 'submission_id', 'TEXT');
        db.exec(`CREATE TABLE IF NOT EXISTS task_materials (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        material_id TEXT NOT NULL REFERENCES work_materials(id) ON DELETE CASCADE,
        PRIMARY KEY(task_id,material_id)
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_page ON notifications(user_id,created_at,id);
      PRAGMA user_version = 8;`);
      });
    }
    if (schemaVersion < 9) {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS assistant_browser_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        api_key_ciphertext TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        revision TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ); PRAGMA user_version = 9;`);
      });
    }
    if (schemaVersion < 10) {
      transaction(db, () => {
        const definition = db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='assistant_preferences'",
          )
          .get()?.sql;
        if (!definition?.includes("'unlimited'")) {
          db.exec(`CREATE TABLE assistant_preferences_v10 (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          answer_style TEXT NOT NULL DEFAULT 'balanced' CHECK(answer_style IN ('concise','balanced','detailed','unlimited')),
          custom_instructions TEXT NOT NULL DEFAULT '',
          share_materials INTEGER NOT NULL DEFAULT 1 CHECK(share_materials IN (0,1)),
          share_live_data INTEGER NOT NULL DEFAULT 1 CHECK(share_live_data IN (0,1)),
          share_history INTEGER NOT NULL DEFAULT 1 CHECK(share_history IN (0,1)),
          updated_at TEXT NOT NULL
        );
        INSERT INTO assistant_preferences_v10
          (user_id,answer_style,custom_instructions,share_materials,share_live_data,share_history,updated_at)
        SELECT user_id,answer_style,custom_instructions,share_materials,share_live_data,share_history,updated_at
        FROM assistant_preferences;
        DROP TABLE assistant_preferences;
        ALTER TABLE assistant_preferences_v10 RENAME TO assistant_preferences;`);
        }
        db.exec('PRAGMA user_version = 10');
      });
    }
    if (schemaVersion < 11) {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS assistant_message_attachments (
        message_id TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 4),
        context_text TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(message_id,attachment_id), UNIQUE(message_id,position)
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_message_attachments_attachment
        ON assistant_message_attachments(attachment_id);
      PRAGMA user_version = 11;`);
      });
    }
    if (schemaVersion < 12) {
      transaction(db, () => {
        if (
          !db
            .prepare('PRAGMA table_info(assistant_preferences)')
            .all()
            .some((column) => column.name === 'vision_enabled')
        )
          db.exec(
            'ALTER TABLE assistant_preferences ADD COLUMN vision_enabled INTEGER NOT NULL DEFAULT 0 CHECK(vision_enabled IN (0,1))',
          );
        db.exec('PRAGMA user_version = 12');
      });
    }
    if (schemaVersion < 13) {
      transaction(db, () => {
        const columns = db
          .prepare('PRAGMA table_info(tasks)')
          .all()
          .map((column) => column.name);
        if (!columns.includes('revision'))
          db.exec('ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
        if (!columns.includes('checklist_json'))
          db.exec("ALTER TABLE tasks ADD COLUMN checklist_json TEXT NOT NULL DEFAULT '[]'");
        if (
          !db
            .prepare('PRAGMA table_info(submissions)')
            .all()
            .some((column) => column.name === 'checklist_json')
        )
          db.exec("ALTER TABLE submissions ADD COLUMN checklist_json TEXT NOT NULL DEFAULT '[]'");
        if (
          !db
            .prepare('PRAGMA table_info(submissions)')
            .all()
            .some((column) => column.name === 'change_summary')
        )
          db.exec("ALTER TABLE submissions ADD COLUMN change_summary TEXT NOT NULL DEFAULT ''");
        db.exec(`
        CREATE TABLE IF NOT EXISTS task_comments (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          submission_id TEXT REFERENCES submissions(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id,created_at,id);
        CREATE TABLE IF NOT EXISTS published_works (
          submission_id TEXT PRIMARY KEY REFERENCES submissions(id) ON DELETE CASCADE,
          channel TEXT NOT NULL,
          url TEXT NOT NULL,
          published_at TEXT,
          note TEXT NOT NULL DEFAULT '',
          featured INTEGER NOT NULL DEFAULT 0 CHECK(featured IN (0,1)),
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_published_works_date ON published_works(published_at);
      `);
        db.exec('PRAGMA user_version = 13');
      });
    }
    if (schemaVersion < 14) {
      transaction(db, () => {
        db.exec(`
        CREATE TABLE IF NOT EXISTS account_drafts (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          draft_key TEXT NOT NULL,
          content_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, draft_key)
        );
        CREATE INDEX IF NOT EXISTS idx_account_drafts_updated ON account_drafts(updated_at);
      `);
        db.exec('PRAGMA user_version = 14');
      });
    }
    if (schemaVersion < 15) {
      transaction(db, () => {
        if (
          !db
            .prepare('PRAGMA table_info(slots)')
            .all()
            .some((column) => column.name === 'stage_deadline')
        )
          db.exec('ALTER TABLE slots ADD COLUMN stage_deadline TEXT');
        db.exec('CREATE INDEX IF NOT EXISTS idx_slots_stage_deadline ON slots(stage_deadline)');
        db.exec('PRAGMA user_version = 15');
      });
    }
    if (schemaVersion < 16) {
      transaction(db, () => {
        if (
          !db
            .prepare('PRAGMA table_info(account_drafts)')
            .all()
            .some((column) => column.name === 'revision')
        )
          db.exec('ALTER TABLE account_drafts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
        db.exec('PRAGMA user_version = 16');
      });
    }
    if (schemaVersion < 17) {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS idempotency_records (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        operation TEXT NOT NULL,
        request_key TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(user_id,operation,request_key)
      ); PRAGMA user_version = 17`);
      });
    }
    if (schemaVersion < 18) {
      transaction(db, () => {
        const slotColumns = db
          .prepare('PRAGMA table_info(slots)')
          .all()
          .map((column) => column.name);
        if (!slotColumns.includes('depends_on_slot_id'))
          db.exec('ALTER TABLE slots ADD COLUMN depends_on_slot_id TEXT REFERENCES slots(id)');
        const claimColumns = db
          .prepare('PRAGMA table_info(claims)')
          .all()
          .map((column) => column.name);
        if (!claimColumns.includes('blocker_reason'))
          db.exec("ALTER TABLE claims ADD COLUMN blocker_reason TEXT NOT NULL DEFAULT ''");
        db.exec('PRAGMA user_version = 18');
      });
    }
    if (schemaVersion < 19) {
      transaction(db, () => {
        if (
          !db
            .prepare('PRAGMA table_info(work_materials)')
            .all()
            .some((column) => column.name === 'source_submission_id')
        )
          db.exec(
            'ALTER TABLE work_materials ADD COLUMN source_submission_id TEXT REFERENCES submissions(id) ON DELETE SET NULL',
          );
        db.exec(
          'CREATE UNIQUE INDEX IF NOT EXISTS idx_material_source_submission ON work_materials(source_submission_id)',
        );
        db.exec('PRAGMA user_version = 19');
      });
    }
    if (schemaVersion < 20) {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS task_templates (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        reference TEXT NOT NULL,
        slots_json TEXT NOT NULL,
        checklist_json TEXT NOT NULL,
        material_ids_json TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL
      ); PRAGMA user_version = 20`);
      });
    }
    if (schemaVersion < 21) {
      transaction(db, () => {
        const columns = db
          .prepare('PRAGMA table_info(tasks)')
          .all()
          .map((column) => column.name);
        if (!columns.includes('original_creator_id'))
          db.exec('ALTER TABLE tasks ADD COLUMN original_creator_id TEXT');
        if (!columns.includes('original_creator_name'))
          db.exec("ALTER TABLE tasks ADD COLUMN original_creator_name TEXT NOT NULL DEFAULT ''");
        db.exec(`UPDATE tasks SET original_creator_id=created_by,
        original_creator_name=COALESCE((SELECT COALESCE(NULLIF(u.nickname,''),u.name) FROM users u WHERE u.id=tasks.created_by),'')
        WHERE original_creator_id IS NULL`);
        db.exec('PRAGMA user_version = 21');
      });
    }
    if (schemaVersion < 22) {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS notification_preferences (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        deadline_mode TEXT NOT NULL DEFAULT 'all' CHECK(deadline_mode IN ('all','day','off')),
        daily_digest INTEGER NOT NULL DEFAULT 0 CHECK(daily_digest IN (0,1)),
        updated_at TEXT NOT NULL
      ); PRAGMA user_version = 22`);
      });
    }
    if (schemaVersion < 23) {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS handover_proposals (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        tasks_json TEXT NOT NULL,
        transfer_role INTEGER NOT NULL DEFAULT 0 CHECK(transfer_role IN (0,1)),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','cancelled')),
        created_at TEXT NOT NULL,
        responded_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_handover_target ON handover_proposals(target_id,status,created_at);
      PRAGMA user_version = 23`);
      });
    }
    if (schemaVersion < 24) {
      transaction(db, () => {
        const existing = new Set(
          db
            .prepare('PRAGMA table_info(task_comments)')
            .all()
            .map((column) => column.name),
        );
        for (const [name, definition] of [
          ['anchor_type', "TEXT NOT NULL DEFAULT 'general'"],
          ['anchor_text', "TEXT NOT NULL DEFAULT ''"],
          ['anchor_attachment_id', 'TEXT REFERENCES attachments(id) ON DELETE SET NULL'],
          ['anchor_page', 'INTEGER'],
          ['anchor_x', 'REAL'],
          ['anchor_y', 'REAL'],
          ['resolved_at', 'TEXT'],
          ['resolved_by', 'TEXT REFERENCES users(id) ON DELETE SET NULL'],
        ])
          if (!existing.has(name))
            db.exec(`ALTER TABLE task_comments ADD COLUMN ${name} ${definition}`);
        db.exec('PRAGMA user_version = 24');
      });
    }
    if (schemaVersion < 25) {
      transaction(db, () => {
        const existing = new Set(
          db
            .prepare('PRAGMA table_info(published_works)')
            .all()
            .map((column) => column.name),
        );
        for (const [name, definition] of [
          ['category', "TEXT NOT NULL DEFAULT ''"],
          ['tags_json', "TEXT NOT NULL DEFAULT '[]'"],
          ['source_credit', "TEXT NOT NULL DEFAULT ''"],
          ['use_scope', "TEXT NOT NULL DEFAULT ''"],
        ])
          if (!existing.has(name))
            db.exec(`ALTER TABLE published_works ADD COLUMN ${name} ${definition}`);
        db.exec(`CREATE TABLE IF NOT EXISTS showcase_favorites (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          PRIMARY KEY(user_id,submission_id)
        ); PRAGMA user_version = 25`);
      });
    }
    if (schemaVersion < 26) {
      transaction(db, () => {
        for (const [table, additions] of [
          [
            'notification_preferences',
            [
              ['quiet_start', "TEXT NOT NULL DEFAULT ''"],
              ['quiet_end', "TEXT NOT NULL DEFAULT ''"],
            ],
          ],
          ['published_works', [['activity_type', "TEXT NOT NULL DEFAULT ''"]]],
          ['task_comments', [['resolution_status', "TEXT NOT NULL DEFAULT 'pending'"]]],
          ['claims', [['blocker_since', 'TEXT']]],
        ]) {
          const existing = new Set(
            db
              .prepare(`PRAGMA table_info(${table})`)
              .all()
              .map((column) => column.name),
          );
          for (const [name, definition] of additions)
            if (!existing.has(name))
              db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        }
        db.exec(`UPDATE task_comments SET resolution_status='confirmed' WHERE resolved_at IS NOT NULL;
          UPDATE claims SET blocker_since=updated_at WHERE blocker_reason!='' AND blocker_since IS NULL;
          CREATE TABLE IF NOT EXISTS operations_events (
            id TEXT PRIMARY KEY, type TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            note TEXT NOT NULL, created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_operations_events_type_time ON operations_events(type,created_at);
          CREATE TABLE IF NOT EXISTS assistant_provider_errors (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            status TEXT NOT NULL, created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_assistant_provider_errors_time ON assistant_provider_errors(created_at);
          PRAGMA user_version = 26`);
      });
    }
    // Keep indexes that depend on migrated columns after every column migration.
    // Running this unconditionally also repairs a version-6 database if a prior
    // process stopped after changing the schema but before creating the index.
    db.exec(`
    CREATE INDEX IF NOT EXISTS idx_assistant_usage_provider
      ON assistant_usage(provider_source,created_at,id);
    CREATE INDEX IF NOT EXISTS idx_claims_user_status ON claims(user_id,status);
    CREATE INDEX IF NOT EXISTS idx_tasks_status_deadline ON tasks(status,deadline);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_dedupe ON notifications(user_id,dedupe_key);
  `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export function record(db, task, user, action, detail) {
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
