// Repair workspaces whose schema version advanced before change_summary was added.
export function migrateV27(db, schemaVersion, { transaction }) {
  if (schemaVersion < 27) {
    transaction(db, () => {
      const columns = db.prepare('PRAGMA table_info(submissions)').all();
      if (!columns.some((column) => column.name === 'change_summary'))
        db.exec("ALTER TABLE submissions ADD COLUMN change_summary TEXT NOT NULL DEFAULT ''");
      db.exec('PRAGMA user_version = 27');
    });
  }
}
