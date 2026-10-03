import { migrateV01ToV10 } from './v01-v10.mjs';
import { migrateV11ToV20 } from './v11-v20.mjs';
import { migrateV21ToV26 } from './v21-v26.mjs';
import { migrateV27 } from './v27-v27.mjs';
import { migrateV28 } from './v28-v28.mjs';
import { migrateV29 } from './v29-v29.mjs';

export const LATEST_SCHEMA_VERSION = 29;

export function migrateStore(db, helpers) {
  // Read once: each range applies all versions newer than the original database.
  const schemaVersion = db.prepare('PRAGMA user_version').get().user_version;
  migrateV01ToV10(db, schemaVersion, helpers);
  migrateV11ToV20(db, schemaVersion, helpers);
  migrateV21ToV26(db, schemaVersion, helpers);
  migrateV27(db, schemaVersion, helpers);
  migrateV28(db, schemaVersion, helpers);
  migrateV29(db, schemaVersion, helpers);
  // Keep indexes that depend on migrated columns after every column migration.
  // Running this unconditionally also repairs a version-6 database if a prior
  // process stopped after changing the schema but before creating the index.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_assistant_usage_provider
      ON assistant_usage(provider_source,created_at,id);
    CREATE INDEX IF NOT EXISTS idx_claims_user_status ON claims(user_id,status);
    CREATE INDEX IF NOT EXISTS idx_tasks_status_deadline ON tasks(status,deadline);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_dedupe ON notifications(user_id,dedupe_key);

    -- Index-only additions. They are created for every database on open, so no
    -- schema version bump is needed and an interrupted upgrade repairs itself.
    --
    -- Task list: server/tasks/list-page.mjs filters by status and orders by
    -- (created_at DESC, rowid DESC); without these every list load built a temp
    -- B-tree over the whole filtered set.
    CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_status_created ON tasks(status,created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_created_by ON tasks(created_by,created_at);

    -- Attachment permission checks: server/routes/downloads.mjs and the delete path
    -- probe these by attachment_id, which had no index whose first column was it.
    CREATE INDEX IF NOT EXISTS idx_task_attachments_attachment ON task_attachments(attachment_id);
    CREATE INDEX IF NOT EXISTS idx_submission_attachments_attachment ON submission_attachments(attachment_id);
    CREATE INDEX IF NOT EXISTS idx_work_material_attachments_attachment ON work_material_attachments(attachment_id);
    CREATE INDEX IF NOT EXISTS idx_users_avatar_attachment ON users(avatar_attachment_id);

    -- Session invalidation (logout, password change, account purge) deletes by user.
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    -- Audit tables that only ever grow.
    CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_operations_events_user ON operations_events(user_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_assistant_provider_errors_user ON assistant_provider_errors(user_id,created_at);

    -- Withdrawing a task clears its reminders.
    CREATE INDEX IF NOT EXISTS idx_notifications_task ON notifications(task_id);

    -- Assistant material index maintenance and usage rollups.
    CREATE INDEX IF NOT EXISTS idx_assistant_material_files_material ON assistant_material_files(material_id);
    CREATE INDEX IF NOT EXISTS idx_assistant_chunks_attachment ON assistant_material_chunks(attachment_id);
    CREATE INDEX IF NOT EXISTS idx_assistant_usage_conversation ON assistant_usage(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_assistant_feedback_user ON assistant_feedback(user_id);
    CREATE INDEX IF NOT EXISTS idx_assistant_work_proposals_user ON assistant_work_proposals(user_id,created_at);

    -- Collaboration, showcase and succession lookups.
    CREATE INDEX IF NOT EXISTS idx_task_comments_submission ON task_comments(submission_id);
    CREATE INDEX IF NOT EXISTS idx_task_comments_anchor_attachment ON task_comments(anchor_attachment_id);
    CREATE INDEX IF NOT EXISTS idx_task_materials_material ON task_materials(material_id);
    CREATE INDEX IF NOT EXISTS idx_reviews_user ON reviews(user_id);
    CREATE INDEX IF NOT EXISTS idx_registration_reviews_user ON registration_reviews(user_id);
    CREATE INDEX IF NOT EXISTS idx_registration_reviews_reviewer ON registration_reviews(reviewer_id);
    CREATE INDEX IF NOT EXISTS idx_showcase_favorites_submission ON showcase_favorites(submission_id);
    CREATE INDEX IF NOT EXISTS idx_handover_proposals_source ON handover_proposals(source_id);
    CREATE INDEX IF NOT EXISTS idx_slots_depends_on ON slots(depends_on_slot_id);
  `);
}
