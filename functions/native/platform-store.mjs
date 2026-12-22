import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
const databaseError = (operation, error) =>
  Object.assign(Error(`平台数据操作失败：${operation}`), { status: 503, cause: error });
const check = (result, operation) => {
  if (result.error) throw databaseError(operation, result.error);
  return result.data;
};

// Atomic conditional updates on the platform's own Postgres row are the fencing
// mechanism. There is no SQL RPC, user-defined trigger, local disk or in-process
// mutex being treated as a substitute for cross-Function concurrency control.
export function createPlatformStore(
  supabase,
  {
    workspace = 'main',
    leaseMs = 120000,
    waitMs = 120000,
    now = Date.now,
    snapshotChunkBytes = 48 * 1024,
    downloadObject = null,
    cache = null,
    headTtlMs = 500,
    // Keep the decompressed workspace in isolate memory only while it is small
    // enough to be safe next to SQLite, WASM and the largest attachment chunks.
    maxCachedDatabaseBytes = 32 * 1024 * 1024,
  } = {},
) {
  const workspaces = () => supabase.from('publicity_native_workspaces');
  const snapshots = () => supabase.from('publicity_native_snapshots');
  // The platform rate-limits database REST calls. Production passes an isolate-
  // scoped cache so read-only requests can share one head read and one snapshot
  // download instead of taking a write lease for every page load.
  let sharedHead = null;
  const snapshotKey = (head) =>
    [head.snapshot_id, head.snapshot_chunks, head.snapshot_sha256, head.snapshot_codec].join('|');
  async function initialize() {
    const existing = check(
      await workspaces().select('id').eq('id', workspace).maybeSingle(),
      '读取工作区',
    );
    if (existing) return;
    check(
      await workspaces().upsert(
        {
          id: workspace,
          revision: 0,
          snapshot_id: null,
          snapshot_chunks: 0,
          snapshot_sha256: null,
          snapshot_codec: 'gzip-v1',
          files: {},
          lease_token: null,
          lease_expires: null,
          updated_at: new Date(now()).toISOString(),
        },
        { onConflict: 'id', ignoreDuplicates: true },
      ),
      '初始化工作区',
    );
  }
  async function readHeadMaybe() {
    const row = check(
      await workspaces().select('*').eq('id', workspace).maybeSingle(),
      '读取工作区',
    );
    if (row && cache) cache.head = { row, at: now() };
    return row;
  }
  async function readHead() {
    const row = await readHeadMaybe();
    if (!row) throw databaseError('读取工作区');
    return row;
  }
  async function readHeadForReader(signal) {
    const load = async () => {
      let row = await readHeadMaybe();
      if (!row) {
        await initialize();
        row = await readHeadMaybe();
      }
      if (!row) throw databaseError('读取工作区');
      return row;
    };
    if (!cache) return load();
    if (cache.head && now() - cache.head.at < headTtlMs) {
      signal?.throwIfAborted();
      return cache.head.row;
    }
    sharedHead ??= load().finally(() => {
      sharedHead = null;
    });
    return sharedHead;
  }
  async function readDatabaseCached(head) {
    if (!head.snapshot_id) return null;
    const key = snapshotKey(head);
    if (cache?.database?.key === key) return cache.database.bytes;
    const bytes = await readDatabase(head);
    if (cache) cache.database = bytes.length <= maxCachedDatabaseBytes ? { key, bytes } : null;
    return bytes;
  }
  async function readDatabase(head) {
    if (!head.snapshot_id) return null;
    let packed;
    if (head.snapshot_codec === 'object-gzip-v1') {
      // Import tooling stages the compressed database as one private Storage
      // object because a snapshot chunk can exceed the platform row-write limit.
      // The next normal commit rewrites the workspace as gzip-v1 chunks.
      const key = `native-import/${head.snapshot_id}.gz`;
      if (head.snapshot_chunks !== 1) throw databaseError('业务数据不完整');
      const row = check(
        await snapshots()
          .select('position_no,data')
          .eq('snapshot_id', head.snapshot_id)
          .eq('position_no', 0)
          .maybeSingle(),
        '读取业务数据',
      );
      if (!row || row.position_no !== 0 || row.data !== key) throw databaseError('业务数据不完整');
      if (downloadObject) {
        packed = await downloadObject(key);
      } else {
        const result = await supabase.storage.from('attachments').download(key);
        if (result.error) throw databaseError('读取业务数据', result.error);
        packed = Buffer.from(await result.data.arrayBuffer());
      }
    } else {
      const rows = [];
      for (let from = 0; from < head.snapshot_chunks; from += 500) {
        rows.push(
          ...check(
            await snapshots()
              .select('position_no,data')
              .eq('snapshot_id', head.snapshot_id)
              .order('position_no')
              .range(from, Math.min(head.snapshot_chunks - 1, from + 499)),
            '读取业务数据',
          ),
        );
      }
      if (
        rows.length !== head.snapshot_chunks ||
        rows.some((row, index) => row.position_no !== index)
      )
        throw databaseError('业务数据不完整');
      packed = Buffer.concat(rows.map((row) => Buffer.from(row.data, 'base64')));
    }
    const bytes =
      head.snapshot_codec === 'gzip-v1' || head.snapshot_codec === 'object-gzip-v1'
        ? gunzipSync(packed, { maxOutputLength: 512 * 1024 * 1024 })
        : packed;
    if (hash(bytes) !== head.snapshot_sha256) throw databaseError('业务数据校验失败');
    return bytes;
  }
  // A rejected commit may still have reached the platform. Only remove a pending
  // snapshot when the committed head does not reference it; when the read-back
  // shows our snapshot won, the chunks must stay.
  async function discardSnapshotIfUnreferenced(snapshotId) {
    if (!snapshotId) return;
    try {
      const head = await readHeadMaybe();
      if (!head || head.snapshot_id === snapshotId) return;
      const removed = await snapshots()
        .delete()
        .eq('workspace_id', workspace)
        .eq('snapshot_id', snapshotId);
      if (removed.error) console.error('Uncommitted snapshot cleanup deferred');
    } catch (error) {
      console.error('Uncommitted snapshot cleanup deferred:', error?.message || String(error));
    }
  }

  async function acquire({ signal } = {}) {
    const start = now();
    let head = await readHeadMaybe();
    if (!head) {
      await initialize();
      head = await readHeadMaybe();
    }
    while (true) {
      signal?.throwIfAborted();
      if (!head) throw databaseError('读取工作区');
      if (!head.lease_token || Date.parse(head.lease_expires) <= now()) {
        const token = randomUUID();
        let update = workspaces()
          .update({ lease_token: token, lease_expires: new Date(now() + leaseMs).toISOString() })
          .eq('id', workspace)
          .eq('revision', head.revision);
        update = head.lease_token
          ? update.eq('lease_token', head.lease_token).eq('lease_expires', head.lease_expires)
          : update.is('lease_token', null);
        const won = check(await update.select('*').maybeSingle(), '锁定工作区');
        if (won) {
          if (cache) cache.head = { row: won, at: now() };
          let current = won;
          let closed = false;
          let failure;
          const abort = new AbortController();
          const assertLease = () => {
            if (closed || failure) throw failure || databaseError('工作区锁已释放');
          };
          let controls = Promise.resolve();
          const serialize = (operation) => {
            const result = controls.then(operation);
            controls = result.catch(() => {});
            return result;
          };
          const renewRecord = async () => {
            assertLease();
            const row = check(
              await workspaces()
                .update({ lease_expires: new Date(now() + leaseMs).toISOString() })
                .eq('id', workspace)
                .eq('lease_token', token)
                .eq('revision', current.revision)
                .select('*')
                .maybeSingle(),
              '保持工作区锁',
            );
            if (!row) throw databaseError('工作区锁已失效');
            current = row;
            if (cache) cache.head = { row, at: now() };
          };
          const renew = () => {
            void serialize(renewRecord).catch((error) => {
              failure = error;
              abort.abort(error);
            });
          };
          const timer = setInterval(renew, Math.max(100, Math.floor(leaseMs / 3)));
          timer.unref?.();
          return {
            token,
            signal: abort.signal,
            recoverInterrupted: Boolean(head.lease_token),
            head: () => current,
            readDatabase: () => readDatabase(current),
            commit(bytes, files) {
              return serialize(async () => {
                assertLease();
                if (bytes.length > 512 * 1024 * 1024)
                  throw Object.assign(
                    Error('业务库超过 512 MiB，未提交不可读快照，请先联系管理员迁移'),
                    { status: 413 },
                  );
                const digest = hash(bytes);
                if (
                  digest === current.snapshot_sha256 &&
                  JSON.stringify(files) === JSON.stringify(current.files)
                )
                  return;
                const changed = digest !== current.snapshot_sha256;
                let snapshotId = current.snapshot_id;
                let chunks = current.snapshot_chunks;
                let pendingSnapshot = null;
                try {
                  if (changed) {
                    snapshotId = randomUUID();
                    pendingSnapshot = snapshotId;
                    const packed = gzipSync(bytes, { level: 6 });
                    chunks = Math.ceil(packed.length / snapshotChunkBytes);
                    for (let offset = 0; offset < chunks; offset += 8) {
                      const rows = [];
                      for (let index = offset; index < Math.min(chunks, offset + 8); index++)
                        rows.push({
                          id: `${snapshotId}:${index}`,
                          workspace_id: workspace,
                          snapshot_id: snapshotId,
                          position_no: index,
                          data: Buffer.from(
                            packed.subarray(
                              index * snapshotChunkBytes,
                              (index + 1) * snapshotChunkBytes,
                            ),
                          ).toString('base64'),
                          created_at: new Date(now()).toISOString(),
                        });
                      check(await snapshots().insert(rows), '保存业务数据');
                      if (Date.parse(current.lease_expires) - now() < (leaseMs * 2) / 3)
                        await renewRecord();
                    }
                  }
                  // Wait for an in-flight renewal before matching its revision. A late
                  // expired writer cannot replace the new owner's head or file manifest.
                  assertLease();
                  const previousSnapshot = current.snapshot_id;
                  const saved = check(
                    await workspaces()
                      .update({
                        revision: Number(current.revision) + 1,
                        snapshot_id: snapshotId,
                        snapshot_chunks: chunks,
                        snapshot_sha256: digest,
                        files,
                        // A files-only commit keeps the existing snapshot rows, so
                        // its codec must keep matching how those rows are stored.
                        snapshot_codec: changed ? 'gzip-v1' : current.snapshot_codec,
                        updated_at: new Date(now()).toISOString(),
                        lease_expires: new Date(now() + leaseMs).toISOString(),
                      })
                      .eq('id', workspace)
                      .eq('lease_token', token)
                      .eq('revision', current.revision)
                      .select('*')
                      .maybeSingle(),
                    '提交工作区',
                  );
                  if (!saved) throw databaseError('提交冲突，未覆盖其他成员的更新');
                  current = saved;
                  if (cache) {
                    cache.head = { row: saved, at: now() };
                    cache.database =
                      bytes.length <= maxCachedDatabaseBytes
                        ? { key: snapshotKey(saved), bytes }
                        : null;
                  }
                  if (previousSnapshot && previousSnapshot !== current.snapshot_id) {
                    // Only this exact superseded immutable snapshot is eligible.
                    // Never delete by "not current": an expired writer could then
                    // erase a different Function's newly uploaded snapshot.
                    try {
                      const removed = await snapshots()
                        .delete()
                        .eq('workspace_id', workspace)
                        .eq('snapshot_id', previousSnapshot);
                      if (removed.error) console.error('Old platform snapshot cleanup deferred');
                    } catch {
                      console.error('Old platform snapshot cleanup deferred');
                    }
                  }
                } catch (error) {
                  // The platform may have accepted a request that reported failure.
                  // Keep the chunks when the read-back head references them.
                  if (pendingSnapshot) await discardSnapshotIfUnreferenced(pendingSnapshot);
                  throw error;
                }
              });
            },
            release() {
              clearInterval(timer);
              return serialize(async () => {
                if (closed) return;
                closed = true;
                for (let attempt = 0; attempt < 3; attempt++) {
                  try {
                    const released = check(
                      await workspaces()
                        .update({ lease_token: null, lease_expires: null })
                        .eq('id', workspace)
                        .eq('lease_token', token)
                        .eq('revision', current.revision)
                        .select('*')
                        .maybeSingle(),
                      '释放工作区',
                    );
                    if (released && cache) cache.head = { row: released, at: now() };
                    return;
                  } catch (error) {
                    if (attempt === 2) throw error;
                    await pause(25 * (attempt + 1));
                  }
                }
              });
            },
          };
        }
      }
      if (now() - start >= waitMs) throw databaseError('工作区繁忙，请稍后重试');
      await pause(25 + Math.floor(Math.random() * 50), signal);
      head = await readHeadMaybe();
    }
  }
  async function openRead({ signal } = {}) {
    signal?.throwIfAborted();
    let head = await readHeadForReader(signal);
    let bytes;
    for (let attempt = 0; ; attempt++) {
      try {
        bytes = await readDatabaseCached(head);
        break;
      } catch (error) {
        // A concurrent commit can delete the superseded snapshot between our head
        // read and the chunk fetch. Retry once against the newest head.
        if (!cache || attempt >= 1) throw error;
        head = await readHead();
      }
    }
    const revision = Number(head.revision);
    const snapshotId = head.snapshot_id;
    return {
      token: null,
      readOnly: true,
      signal: signal || new AbortController().signal,
      recoverInterrupted: false,
      head: () => head,
      readDatabase: async () => bytes,
      async commit(nextBytes, files) {
        // A GET normally never writes. Reminder materialization and chunked
        // download preparation do; upgrade to a lease only for that write, and
        // refuse to overwrite a newer revision this reader never saw.
        const writer = await acquire({ signal: AbortSignal.timeout(30000) });
        try {
          const current = writer.head();
          if (Number(current.revision) !== revision || current.snapshot_id !== snapshotId)
            throw Object.assign(databaseError('保存工作区'), {
              status: 409,
              message: '业务数据已被其他成员更新，请刷新后重试',
            });
          await writer.commit(nextBytes, files);
        } finally {
          await writer.release();
        }
      },
      release: async () => {},
    };
  }
  return { initialize, readHead, readDatabase, acquire, openRead };
}
