import { nativeContext } from './context.mjs';

// Failed or aborted commits can leave immutable snapshot rows that no head
// references. Only snapshots older than a generous window are eligible, so this
// can never race a commit that is still uploading chunks.
export async function sweepSupersededSnapshots(
  client,
  {
    workspace = 'main',
    cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    limit = 5,
  } = {},
) {
  const head = await client
    .from('publicity_native_workspaces')
    .select('snapshot_id')
    .eq('id', workspace)
    .maybeSingle();
  if (head.error) return 0;
  const current = head.data?.snapshot_id || null;
  const rows = await client
    .from('publicity_native_snapshots')
    .select('snapshot_id')
    .lt('created_at', cutoff)
    .range(0, 199);
  if (rows.error) return 0;
  const stale = [...new Set(rows.data.map((row) => row.snapshot_id))]
    .filter((snapshotId) => snapshotId && snapshotId !== current)
    .slice(0, limit);
  let removed = 0;
  for (const snapshotId of stale) {
    const result = await client
      .from('publicity_native_snapshots')
      .delete()
      .eq('workspace_id', workspace)
      .eq('snapshot_id', snapshotId);
    if (!result.error) removed += 1;
  }
  return removed;
}

// Referenced immutable objects are retained. Old, unreferenced staging, preview
// and backup chunks are cleaned in small batches during visits, without cron.
export async function collectNativeGarbage() {
  const context = nativeContext();
  if (!context.blobs.remove || !context.supabase) return;
  const db = context.db,
    client = context.supabase,
    time = new Date().toISOString();
  const referenced = new Set();
  const remember = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) remember(item);
    } else if (value && typeof value === 'object') {
      if (typeof value.key === 'string') referenced.add(value.key);
      for (const item of Object.values(value)) remember(item);
    }
  };
  for (const file of context.files.values()) remember(file.chunks);
  const has = (name) =>
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (has('native_uploads'))
    for (const row of db.prepare('SELECT chunks FROM native_uploads WHERE expires_at>?').all(time))
      remember(JSON.parse(row.chunks));
  if (has('native_downloads'))
    for (const row of db
      .prepare('SELECT metadata FROM native_downloads WHERE expires_at>?')
      .all(time))
      remember(JSON.parse(row.metadata));
  const relays = await client.from('publicity_native_relays').select('images,expires_at');
  if (relays.error) throw Error('Cannot verify active image references');
  for (const row of relays.data) if (row.expires_at > time) remember(row.images);
  db.exec(
    'CREATE TABLE IF NOT EXISTS native_gc_cursor (id INTEGER PRIMARY KEY,position INTEGER NOT NULL)',
  );
  const offset =
    db.prepare('SELECT position FROM native_gc_cursor WHERE id=1').get()?.position || 0;
  const candidates = await client
    .from('publicity_native_objects')
    .select('id')
    .lt('created_at', new Date(Date.now() - 2 * 3600000).toISOString())
    .order('created_at')
    .range(offset, offset + 99);
  if (candidates.error) throw Error('Cannot inspect temporary object references');
  const keys = candidates.data
    .filter((row) => !referenced.has(row.id))
    .map((row) => row.id)
    .slice(0, 25);
  await context.blobs.remove(keys);
  // Rotate past retained objects too; a long-lived attachment at the front of
  // the list must not prevent later temporary objects from ever being visited.
  db.prepare('INSERT OR REPLACE INTO native_gc_cursor VALUES (1,?)').run(
    candidates.data.length < 100 ? 0 : Math.max(0, offset + candidates.data.length - keys.length),
  );
  // Expired mailbox state never remains usable after cancellation or a crash.
  const expired = await client
    .from('publicity_native_relays')
    .select('id')
    .lt('expires_at', time)
    .range(0, 24);
  if (expired.error) throw Error('Cannot inspect expired relay requests');
  for (const row of expired.data) {
    const removed = await client
      .from('publicity_native_relay_events')
      .delete()
      .eq('relay_id', row.id);
    // A head deleted before its events would hide those orphan rows from every
    // later sweep, so keep the expired head until its events are gone.
    if (removed.error) throw Error('Cannot clean expired relay events');
    const retired = await client
      .from('publicity_native_relays')
      .delete()
      .eq('id', row.id)
      .lt('expires_at', time);
    if (retired.error) throw Error('Cannot clean expired relay requests');
  }
  await sweepSupersededSnapshots(client).catch((error) =>
    console.error('Snapshot sweep deferred:', error?.message || String(error)),
  );
}
