// Append-only migrations for this version range. Keep existing upgrades stable.
export function migrateV21ToV26(db, schemaVersion, { transaction, id }) {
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
          if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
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
}
