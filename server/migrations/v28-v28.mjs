export function migrateV28(db, schemaVersion, { transaction }) {
  if (schemaVersion < 28)
    transaction(db, () => {
      const columns = db.prepare('PRAGMA table_info(assistant_conversations)').all();
      if (!columns.some((column) => column.name === 'operation_mode'))
        db.exec(`ALTER TABLE assistant_conversations ADD COLUMN operation_mode TEXT NOT NULL DEFAULT 'chat'
          CHECK(operation_mode IN ('chat','work'))`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS assistant_work_proposals (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
          message_id TEXT NOT NULL UNIQUE REFERENCES assistant_messages(id) ON DELETE CASCADE,
          action TEXT NOT NULL CHECK(action IN ('create','edit','claim','submit','review')),
          request_json TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          preview TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending','executing','executed','rejected','failed')),
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          result_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_assistant_work_conversation
          ON assistant_work_proposals(conversation_id,message_id);
        PRAGMA user_version = 28;
      `);
    });
}
