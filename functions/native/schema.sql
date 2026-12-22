-- Additive platform migration. Existing v8 application tables are untouched.
-- Submit through Qoder's migration tool with the actual current version/fingerprint.
-- Form below is exactly what validator sites-pg17-ddl-v3 accepts: app. prefix,
-- table-level PRIMARY KEY, USING btree. The snapshot chunk column is position_no
-- because the validator rejects a bare column named position (unsupported_ddl)
-- and also rejects the quoted form "position".
CREATE TABLE app.publicity_native_workspaces (id text NOT NULL, revision bigint NOT NULL, snapshot_id uuid, snapshot_chunks integer NOT NULL, snapshot_sha256 text, snapshot_codec text NOT NULL, files jsonb NOT NULL, lease_token uuid, lease_expires timestamptz, updated_at timestamptz NOT NULL, PRIMARY KEY (id));
CREATE TABLE app.publicity_native_snapshots (id text NOT NULL, workspace_id text NOT NULL, snapshot_id uuid NOT NULL, position_no integer NOT NULL, data text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (id));
CREATE INDEX publicity_native_snapshot_lookup ON app.publicity_native_snapshots USING btree (snapshot_id, position_no);
CREATE TABLE app.publicity_native_relays (id uuid NOT NULL, user_id text NOT NULL, sequence integer NOT NULL, bytes integer NOT NULL, started boolean NOT NULL, done boolean NOT NULL, error text, status integer, content_type text, images jsonb NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY (id));
CREATE TABLE app.publicity_native_relay_events (id text NOT NULL, relay_id uuid NOT NULL, sequence integer NOT NULL, data text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (id));
CREATE INDEX publicity_native_relay_lookup ON app.publicity_native_relay_events USING btree (relay_id, sequence);
CREATE TABLE app.publicity_native_objects (id text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (id));
CREATE INDEX publicity_native_objects_age ON app.publicity_native_objects USING btree (created_at);
