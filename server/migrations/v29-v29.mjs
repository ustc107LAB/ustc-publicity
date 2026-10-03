export function migrateV29(db, schemaVersion, { transaction }) {
  if (schemaVersion < 29)
    transaction(db, () => {
      db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS assistant_material_bigrams_fts USING fts5(terms, tokenize='unicode61');
      DELETE FROM assistant_material_bigrams_fts;
      INSERT INTO assistant_material_bigrams_fts(rowid,terms)
        SELECT c.rowid,publicity_bigrams(c.content || ' ' || c.source_name || ' ' || m.title)
        FROM assistant_material_chunks c JOIN work_materials m ON m.id=c.material_id;
      CREATE TRIGGER IF NOT EXISTS assistant_material_bigrams_ai AFTER INSERT ON assistant_material_chunks BEGIN
        INSERT INTO assistant_material_bigrams_fts(rowid,terms) VALUES(new.rowid,
          publicity_bigrams(new.content || ' ' || new.source_name || ' ' ||
            COALESCE((SELECT title FROM work_materials WHERE id=new.material_id),'')));
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_material_bigrams_ad AFTER DELETE ON assistant_material_chunks BEGIN
        DELETE FROM assistant_material_bigrams_fts WHERE rowid=old.rowid;
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_material_bigrams_au AFTER UPDATE ON assistant_material_chunks BEGIN
        DELETE FROM assistant_material_bigrams_fts WHERE rowid=old.rowid;
        INSERT INTO assistant_material_bigrams_fts(rowid,terms) VALUES(new.rowid,
          publicity_bigrams(new.content || ' ' || new.source_name || ' ' ||
            COALESCE((SELECT title FROM work_materials WHERE id=new.material_id),'')));
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_material_bigrams_title AFTER UPDATE OF title ON work_materials BEGIN
        UPDATE assistant_material_bigrams_fts SET terms=publicity_bigrams(
          (SELECT c.content || ' ' || c.source_name || ' ' || new.title
            FROM assistant_material_chunks c WHERE c.rowid=assistant_material_bigrams_fts.rowid))
        WHERE rowid IN (SELECT rowid FROM assistant_material_chunks WHERE material_id=new.id);
      END;
      PRAGMA user_version=29;
    `);
    });
}
