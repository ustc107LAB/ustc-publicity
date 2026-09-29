import { migrateV01ToV10 } from './v01-v10.mjs';
import { migrateV11ToV20 } from './v11-v20.mjs';
import { migrateV21ToV26 } from './v21-v26.mjs';
import { migrateV27 } from './v27-v27.mjs';
import { migrateV28 } from './v28-v28.mjs';

export const LATEST_SCHEMA_VERSION = 28;

export function migrateStore(db, helpers) {
  // Read once: each range applies all versions newer than the original database.
  const schemaVersion = db.prepare('PRAGMA user_version').get().user_version;
  migrateV01ToV10(db, schemaVersion, helpers);
  migrateV11ToV20(db, schemaVersion, helpers);
  migrateV21ToV26(db, schemaVersion, helpers);
  migrateV27(db, schemaVersion, helpers);
  migrateV28(db, schemaVersion, helpers);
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
}
