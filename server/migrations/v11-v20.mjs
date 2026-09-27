// Append-only migrations for this version range. Keep existing upgrades stable.
export function migrateV11ToV20(db, schemaVersion, { transaction, id }) {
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
}
