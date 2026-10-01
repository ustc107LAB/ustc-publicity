-- Custom SQL migration file, put your code below! --
INSERT INTO sites_revision (id,revision) VALUES (1,0);
--> statement-breakpoint
CREATE VIRTUAL TABLE assistant_material_chunks_fts USING fts5(content,source_name,location,content='assistant_material_chunks',content_rowid='rowid',tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER assistant_material_chunks_ai AFTER INSERT ON assistant_material_chunks BEGIN
  INSERT INTO assistant_material_chunks_fts(rowid,content,source_name,location) VALUES (new.rowid,new.content,new.source_name,new.location);
END;
--> statement-breakpoint
CREATE TRIGGER assistant_material_chunks_ad AFTER DELETE ON assistant_material_chunks BEGIN
  INSERT INTO assistant_material_chunks_fts(assistant_material_chunks_fts,rowid,content,source_name,location) VALUES ('delete',old.rowid,old.content,old.source_name,old.location);
END;
--> statement-breakpoint
CREATE TRIGGER assistant_material_chunks_au AFTER UPDATE ON assistant_material_chunks BEGIN
  INSERT INTO assistant_material_chunks_fts(assistant_material_chunks_fts,rowid,content,source_name,location) VALUES ('delete',old.rowid,old.content,old.source_name,old.location);
  INSERT INTO assistant_material_chunks_fts(rowid,content,source_name,location) VALUES (new.rowid,new.content,new.source_name,new.location);
END;
