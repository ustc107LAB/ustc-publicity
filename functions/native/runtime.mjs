import { createApp } from '../../server/app.mjs';
import { createFetchTransport } from '../../server/fetch-transport.mjs';
import { initializeNativeRuntime } from './bootstrap.mjs';
import { withNativeContext } from './context.mjs';
import { initializeFiles, fileManifest } from './fs.mjs';
import { createPlatformStore } from './platform-store.mjs';
import { collectNativeGarbage } from './garbage.mjs';
import { applyPendingGuardrails } from './guardrails.mjs';
import { restoreDownloadRegistrations } from './transfers.mjs';

// One logical workspace may be served by many unrelated edge isolates. The
// platform row lease fences writes; AsyncLocalStorage only isolates this request.
export function createNativeHandler({
  bindings,
  appOptions = {},
  allowEmpty = false,
  initialize = initializeNativeRuntime,
}) {
  // One handler lives for the whole edge isolate in production. Read-only
  // requests share its head row and snapshot bytes instead of taking a write
  // lease, which keeps a page load well below the platform API rate limit.
  const storeCache = { head: null, database: null };
  let lastGarbageAt = 0;
  const garbageIntervalMs = 10 * 60 * 1000;
  return async function nativeHandler(request, connection = {}) {
    const bound = await bindings(request);
    await initialize(bound.blobs);
    const store =
      bound.store ||
      createPlatformStore(bound.supabase, {
        downloadObject: bound.blobs?.downloadObject,
        cache: storeCache,
      });
    // Browser relay callbacks only write relay rows through the platform client;
    // they never modify the workspace snapshot, so they do not need a write lease.
    const readOnly =
      ['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase()) ||
      /^\/api\/assistant\/browser-response\/[a-f0-9-]{36}$/i.test(new URL(request.url).pathname);
    let lease =
      readOnly && store.openRead
        ? await store.openRead({ signal: request.signal })
        : await store.acquire({ signal: request.signal });
    let initial;
    try {
      initial = await lease.readDatabase();
    } catch (error) {
      await lease.release();
      throw error;
    }
    if (!initial && !allowEmpty && !appOptions.demo) {
      await lease.release();
      throw Object.assign(Error('尚未导入原工作区数据；为避免空库上线，已停止初始化'), {
        status: 503,
      });
    }
    const context = {
      ...bound,
      store,
      databaseBytes: initial,
      recoverInterrupted: lease.recoverInterrupted,
      jobs: new Set(),
      requiredDownloads: [],
      files: new Map(),
      directories: new Set(['/']),
      leaseHeld: Boolean(lease && !lease.readOnly),
      suspended: false,
    };
    let app,
      closed = false,
      savedVersion = -1,
      savedFiles,
      loadedRevision = Number(lease.head().revision),
      loadedSnapshotId = lease.head().snapshot_id ?? null,
      persistenceFailure;
    let operations = Promise.resolve();
    const serial = (operation) => {
      const result = operations.then(() => withNativeContext(context, operation));
      operations = result.catch(() => {});
      return result;
    };
    const settleJobs = async () => {
      while (context.jobs.size) await Promise.all([...context.jobs]);
    };
    const guardrailDirty = () => {
      const state = context.guardrailState;
      return Boolean(state && state.revision > state.savedRevision);
    };
    const resumeLease = async () => {
      if (lease) {
        context.leaseHeld = !lease.readOnly;
        return;
      }
      if (closed) return;
      // Even an aborted model must refresh and release its usage reservation.
      // Use an independent bounded cleanup signal, not the cancelled client.
      const next = await store.acquire({ signal: AbortSignal.timeout(30000) });
      try {
        const head = next.head();
        const revision = Number(head.revision);
        const snapshotId = head.snapshot_id ?? null;
        const changed = revision !== loadedRevision || snapshotId !== loadedSnapshotId;
        if (changed) {
          const bytes = await next.readDatabase();
          if (!bytes) throw Error('Persisted workspace disappeared');
          app.db.replace(bytes);
          for (const file of context.files.keys())
            if (
              file.startsWith('/workspace/uploads/') &&
              !file.startsWith('/workspace/uploads/.pending/')
            )
              context.files.delete(file);
          initializeFiles(head.files);
        }
        const pendingApplied = applyPendingGuardrails(app.db, context);
        lease = next;
        context.leaseHeld = true;
        if (changed) {
          if (pendingApplied) savedVersion = -1;
          else savedVersion = app.db.version;
          savedFiles = JSON.stringify(fileManifest());
        } else if (pendingApplied && savedVersion === app.db.version) {
          savedVersion = -1;
        }
        loadedRevision = revision;
        loadedSnapshotId = snapshotId;
      } catch (error) {
        await next.release();
        throw error;
      }
    };
    const save = async () => {
      if (!app || closed) return;
      if (!lease) {
        if (context.suspended || !guardrailDirty()) return;
        await resumeLease();
        if (!lease) return;
      }
      if (persistenceFailure) throw persistenceFailure;
      let version = -1,
        encoded = '',
        guardrailRevision = 0;
      try {
        await settleJobs();
        lease.signal.throwIfAborted();
        const files = fileManifest();
        encoded = JSON.stringify(files);
        // The version, snapshot bytes and file manifest must describe the same
        // state. Stamp the exported version after the commit would record writes
        // that landed while the snapshot was in flight as already persisted,
        // silently dropping them (including guard or budget releases).
        version = app.db.version;
        guardrailRevision = context.guardrailState?.revision ?? 0;
        if (savedVersion === version && encoded === savedFiles) return;
        const bytes = app.db.export();
        await lease.commit(bytes, files);
        savedVersion = version;
        savedFiles = encoded;
        if (context.guardrailState)
          context.guardrailState.savedRevision = Math.max(
            context.guardrailState.savedRevision,
            guardrailRevision,
          );
        if (!lease.readOnly) {
          const committed = lease.head();
          loadedRevision = Number(committed.revision);
          loadedSnapshotId = committed.snapshot_id ?? null;
        }
      } catch (error) {
        // A read may lazily materialize reminders or a download manifest. When a
        // different member commits in between, the read itself already succeeded;
        // dropping that optional side effect is better than returning 503 to a
        // plain GET. Real storage failures still fail the request.
        if (lease?.readOnly && error?.status === 409) {
          if (context.requiredDownloads.length) {
            try {
              await persistRequiredDownloads();
            } catch (recoveryError) {
              persistenceFailure = recoveryError;
              throw recoveryError;
            }
            return;
          }
          console.error('Optional read-path write skipped:', error.message);
          if (version >= 0) {
            savedVersion = version;
            savedFiles = encoded;
          }
          return;
        }
        // Never persist a failed request later in cleanup after the client has
        // already received 503. Retrying that hidden write can duplicate tasks.
        persistenceFailure = error;
        throw error;
      }
    };
    context.flush = () => serial(save);
    context.suspend = () =>
      serial(async () => {
        await save();
        context.suspended = true;
        if (lease) {
          const held = lease;
          lease = null;
          context.leaseHeld = false;
          await held.release();
        }
      });
    context.resume = () =>
      serial(async () => {
        context.suspended = false;
        await resumeLease();
      });
    const release = async () => {
      if (!lease) {
        context.leaseHeld = false;
        return;
      }
      const held = lease;
      lease = null;
      context.leaseHeld = false;
      await held.release();
    };
    // Unlike reminders, a chunked-download registration is required by the manifest
    // already built for the caller. Merge only that registration onto the newest
    // committed snapshot on a fresh lease rather than overwriting concurrent writes
    // or returning a download ID whose parts will all 404.
    const persistRequiredDownloads = async () => {
      const next = await store.acquire({ signal: AbortSignal.timeout(30000) });
      try {
        const bytes = await next.readDatabase();
        if (!bytes) throw Error('Persisted workspace disappeared');
        app.db.replace(bytes);
        context.files.clear();
        context.directories.clear();
        context.directories.add('/');
        initializeFiles(next.head().files);
        restoreDownloadRegistrations(app.db, context.requiredDownloads);
        const files = fileManifest();
        const version = app.db.version;
        const committed = app.db.export();
        await next.commit(committed, files);
        savedVersion = version;
        savedFiles = JSON.stringify(files);
        loadedRevision = Number(next.head().revision);
        loadedSnapshotId = next.head().snapshot_id ?? null;
      } finally {
        await next
          .release()
          .catch((error) => console.error('Committed download unlock deferred:', error.message));
      }
    };
    const repairGuardrails = async () => {
      const state = context.guardrailState;
      if (!state || state.revision <= state.savedRevision) return false;
      if (!state.releases.reservations.size && !state.releases.inflight.size) return false;
      context.suspended = false;
      if (lease) {
        const held = lease;
        lease = null;
        context.leaseHeld = false;
        await held.release().catch(() => {});
      }
      let lastError;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const next = await store.acquire({ signal: AbortSignal.timeout(30000) });
          try {
            const bytes = await next.readDatabase();
            if (!bytes) throw Error('Persisted workspace disappeared');
            // Repair only the guardrail rows on top of the latest committed
            // snapshot; failed request output must not be committed later.
            app.db.replace(bytes);
            context.files.clear();
            context.directories.clear();
            context.directories.add('/');
            initializeFiles(next.head().files);
            const hasReservations = Boolean(
              app.db
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_assistant_reservations'",
                )
                .get(),
            );
            const hasInflight = Boolean(
              app.db
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_assistant_inflight'",
                )
                .get(),
            );
            for (const reservationId of state.releases.reservations)
              if (hasReservations)
                app.db
                  .prepare('DELETE FROM native_assistant_reservations WHERE id=?')
                  .run(reservationId);
            for (const inflightId of state.releases.inflight)
              if (hasInflight)
                app.db.prepare('DELETE FROM native_assistant_inflight WHERE id=?').run(inflightId);
            state.pendingRenewals.clear();
            state.pendingDeletes.clear();
            const files = fileManifest();
            await next.commit(app.db.export(), files);
            state.savedRevision = state.revision;
            savedVersion = app.db.version;
            savedFiles = JSON.stringify(files);
            await next.release();
            return true;
          } catch (error) {
            await next.release().catch(() => {});
            throw error;
          }
        } catch (error) {
          lastError = error;
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      throw lastError;
    };
    const cleanup = () =>
      serial(async () => {
        if (closed) return;
        let saveFailure;
        try {
          if (lease && !persistenceFailure) {
            context.finishMetrics?.(false);
            try {
              await save();
            } catch (error) {
              saveFailure = error;
            }
          }
          if (guardrailDirty()) {
            try {
              await repairGuardrails();
            } catch (error) {
              console.error('Guardrail release repair deferred:', error?.message || error);
            }
          }
          if (saveFailure) throw saveFailure;
        } finally {
          try {
            await release();
          } finally {
            closed = true;
            app?.close();
            app?.db.close();
            for (const image of context.imageHandles || []) {
              try {
                image.free();
              } catch {}
            }
            context.files.clear();
          }
        }
      });
    return withNativeContext(context, async () => {
      try {
        initializeFiles(lease.head().files);
        app = createApp({
          ...appOptions,
          database: ':memory:',
          uploadDir: '/workspace/uploads',
          startupReminderScan: !readOnly,
          automaticBackupDir: '',
          automaticBackupIntervalHours: 0,
          httpServerFactory: (dispatch, options) =>
            createFetchTransport(dispatch, {
              ...options,
              beforeHeaders: context.flush,
              beforeWrite: context.flush,
              beforeFinish: () =>
                serial(async () => {
                  context.finishMetrics?.(true);
                  await save();
                  // The write has committed. A failed unlock must not turn a
                  // committed task into a failed response inviting a duplicate.
                  // Its fenced lease still expires if the platform stays down.
                  await release().catch((error) =>
                    console.error('Committed workspace unlock deferred:', error.message),
                  );
                }),
              afterComplete: cleanup,
            }),
        });
        // Creation materializes due reminders once per visit. No timers outlive
        // the HTTP invocation (the user explicitly accepted delayed reminders).
        app.close();
        context.db = app.db;
        if (lease.readOnly) {
          // A read must stay a read. Snapshot creation-time side effects only
          // when the request itself writes (chunked download preparation).
          savedVersion = app.db.version;
          savedFiles = JSON.stringify(fileManifest());
        }
        if (!readOnly && Date.now() - lastGarbageAt >= garbageIntervalMs) {
          lastGarbageAt = Date.now();
          await collectNativeGarbage().catch((error) =>
            console.error('Temporary object cleanup deferred:', error.message),
          );
        }
        return await app.server.fetch(request, connection);
      } catch (error) {
        await cleanup();
        throw error;
      }
    });
  };
}
