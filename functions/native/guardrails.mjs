import { randomUUID } from 'node:crypto';
import { estimatedPromptUnits } from '../../server/assistant-provider.mjs';
import { nativeContext } from './context.mjs';
const fail = (message) => {
  throw Object.assign(Error(message), { status: 429 });
};
// The platform may terminate an invocation on client disconnect before its
// finally block runs. A short lease refreshed while the request is active lets
// abandoned rows expire quickly; the long legacy expiry is purged on sight.
const INFLIGHT_TTL_MS = 90 * 1000;
const LEGACY_INFLIGHT_CUTOFF_MS = 10 * 60 * 1000;
const schemaInitialized = new WeakSet();

function tableExists(db, name) {
  return Boolean(
    db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
  );
}

function guardrailState(context) {
  context.guardrailState ??= {
    revision: 0,
    savedRevision: 0,
    releases: { reservations: new Set(), inflight: new Set() },
    pendingRenewals: new Map(),
    pendingDeletes: new Map(),
  };
  return context.guardrailState;
}

// Reapply guardrail changes that happened while the workspace lease was
// suspended. Called after the in-memory database is reloaded or the lease is
// reacquired; returns true when the database was mutated and needs a commit.
export function applyPendingGuardrails(db, context) {
  const state = context?.guardrailState;
  if (!state) return false;
  let applied = false;
  const inflight = tableExists(db, 'native_assistant_inflight');
  const reservations = tableExists(db, 'native_assistant_reservations');
  if (state.pendingRenewals.size) {
    if (inflight) {
      const update = db.prepare('UPDATE native_assistant_inflight SET expires_at=? WHERE id=?');
      for (const [id, expiresAt] of state.pendingRenewals) {
        update.run(expiresAt, id);
        applied = true;
      }
    }
    state.pendingRenewals.clear();
  }
  if (state.pendingDeletes.size) {
    for (const [table, id] of state.pendingDeletes.values()) {
      if (table === 'inflight' && inflight) {
        db.prepare('DELETE FROM native_assistant_inflight WHERE id=?').run(id);
        applied = true;
      } else if (table === 'reservations' && reservations) {
        db.prepare('DELETE FROM native_assistant_reservations WHERE id=?').run(id);
        applied = true;
      }
    }
    state.pendingDeletes.clear();
  }
  return applied;
}

export function createAssistantGuardrails({
  sharedUsageForToday,
  toolDefinitions,
  dailyTokenLimit,
}) {
  const db = nativeContext().db;
  // The composition root creates guardrails before publishing context.db.
  // Resolve it lazily so refreshed in-memory connections are always observed.
  const current = () => {
    const value = db || nativeContext().db;
    if (!schemaInitialized.has(value)) {
      value.exec(`CREATE TABLE IF NOT EXISTS native_assistant_rates (user_id TEXT PRIMARY KEY,count INTEGER NOT NULL,reset_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS native_assistant_inflight (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,conversation_id TEXT NOT NULL DEFAULT '',expires_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS native_assistant_reservations (id TEXT PRIMARY KEY,amount INTEGER NOT NULL,unlimited INTEGER NOT NULL,started_at TEXT NOT NULL,expires_at INTEGER NOT NULL)`);
      const columns = value.prepare('PRAGMA table_info(native_assistant_inflight)').all();
      if (!columns.some((column) => column.name === 'conversation_id'))
        value.exec(
          "ALTER TABLE native_assistant_inflight ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''",
        );
      schemaInitialized.add(value);
    }
    const now = Date.now();
    value
      .prepare('DELETE FROM native_assistant_inflight WHERE expires_at<=? OR expires_at>?')
      .run(now, now + LEGACY_INFLIGHT_CUTOFF_MS);
    value.prepare('DELETE FROM native_assistant_reservations WHERE expires_at<=?').run(now);
    return value;
  };
  function readable(table) {
    const value = db || nativeContext().db;
    return tableExists(value, table) ? value : null;
  }
  const owned = new Map(); // userId -> [{ id, conversationId, timer }]
  function rateLimit(userId) {
    const sql = current(),
      time = Date.now();
    const stored = sql.prepare('SELECT * FROM native_assistant_rates WHERE user_id=?').get(userId);
    const bucket = stored && stored.reset_at > time ? stored : { count: 0, reset_at: time + 60000 };
    if (bucket.count >= 12) fail('提问过于频繁，请稍后再问小宣');
    sql
      .prepare('INSERT OR REPLACE INTO native_assistant_rates VALUES (?,?,?)')
      .run(userId, bucket.count + 1, bucket.reset_at);
  }
  function hasInflight(userId, conversationId = null) {
    const sql = readable('native_assistant_inflight');
    if (!sql) return false;
    const now = Date.now();
    if (conversationId === null)
      return (
        sql
          .prepare(
            'SELECT COUNT(*) AS count FROM native_assistant_inflight WHERE user_id=? AND expires_at>? AND expires_at<=?',
          )
          .get(userId, now, now + LEGACY_INFLIGHT_CUTOFF_MS).count > 0
      );
    return (
      sql
        .prepare(
          "SELECT COUNT(*) AS count FROM native_assistant_inflight WHERE user_id=? AND expires_at>? AND expires_at<=? AND (conversation_id=? OR conversation_id='')",
        )
        .get(userId, now, now + LEGACY_INFLIGHT_CUTOFF_MS, conversationId).count > 0
    );
  }
  function acquireInflight(userId, conversationId = '') {
    const sql = current();
    if (
      sql
        .prepare(
          'SELECT COUNT(*) AS count FROM native_assistant_inflight WHERE user_id=? AND conversation_id=?',
        )
        .get(userId, conversationId).count >= 2
    )
      fail('小宣还在回答你的上一个问题，请等回答结束后再提问');
    const id = randomUUID();
    sql
      .prepare(
        'INSERT INTO native_assistant_inflight (id,user_id,conversation_id,expires_at) VALUES (?,?,?,?)',
      )
      .run(id, userId, conversationId, Date.now() + INFLIGHT_TTL_MS);
    const startedAt = Date.now();
    const timer = setInterval(
      () => {
        try {
          // A live invocation renews its lease, but a leaked interval must not
          // keep an abandoned row alive forever.
          if (Date.now() - startedAt > 10 * 60 * 1000) {
            clearInterval(timer);
            return;
          }
          const context = nativeContext();
          const state = guardrailState(context);
          const expiresAt = Date.now() + INFLIGHT_TTL_MS;
          if (context.leaseHeld === false) {
            state.pendingRenewals.set(id, expiresAt);
          } else {
            current()
              .prepare('UPDATE native_assistant_inflight SET expires_at=? WHERE id=?')
              .run(expiresAt, id);
          }
          state.revision++;
        } catch {
          /* The workspace may already be closing. */
        }
      },
      Math.floor(INFLIGHT_TTL_MS / 3),
    );
    timer.unref?.();
    const entries = owned.get(userId) || [];
    entries.push({ id, conversationId, timer });
    owned.set(userId, entries);
  }
  function releaseInflight(userId, conversationId = null) {
    const entries = owned.get(userId) || [];
    const index = conversationId
      ? entries.findIndex((entry) => entry.conversationId === conversationId)
      : entries.length - 1;
    const [entry] = index >= 0 ? entries.splice(index, 1) : [];
    if (entry) {
      clearInterval(entry.timer);
      const context = nativeContext();
      const state = guardrailState(context);
      state.releases.inflight.add(entry.id);
      state.revision++;
      if (context.leaseHeld === false) {
        state.pendingDeletes.set('inflight:' + entry.id, ['inflight', entry.id]);
      } else {
        current().prepare('DELETE FROM native_assistant_inflight WHERE id=?').run(entry.id);
      }
    }
    if (entries.length) owned.set(userId, entries);
    else owned.delete(userId);
  }
  function sharedBudgetSnapshot() {
    const sql = readable('native_assistant_reservations');
    if (!sql) return { reservedTokens: 0, unlimitedInFlight: false, unlimitedStartedAt: null };
    const now = Date.now();
    const total = sql
      .prepare(
        'SELECT COALESCE(SUM(amount),0) AS total FROM native_assistant_reservations WHERE expires_at>?',
      )
      .get(now).total;
    const unlimited = sql
      .prepare(
        'SELECT started_at FROM native_assistant_reservations WHERE unlimited=1 AND expires_at>? ORDER BY started_at LIMIT 1',
      )
      .get(now);
    return {
      reservedTokens: total,
      unlimitedInFlight: Boolean(unlimited),
      unlimitedStartedAt: unlimited?.started_at || null,
    };
  }
  function reserveSharedBudget(messages, completionLimit, mayUseTools) {
    const sql = current(),
      shared = sharedBudgetSnapshot();
    if (shared.unlimitedInFlight) fail('共享模型正在生成不限长度的回答，请稍后再试');
    const used = Number(sharedUsageForToday().totalTokens || 0);
    const minimum = Math.max(
      4096,
      estimatedPromptUnits(messages) * 2 +
        (completionLimit ?? 0) +
        (mayUseTools
          ? 60000 + Math.min(512, completionLimit ?? 512) + JSON.stringify(toolDefinitions).length
          : 0),
    );
    const unlimited = completionLimit === null;
    const amount = unlimited ? dailyTokenLimit - used - shared.reservedTokens : minimum;
    if (amount < minimum || used + shared.reservedTokens + amount > dailyTokenLimit)
      fail('共享模型今天已达到 1000 万 token 额度，请填写个人 API Key 后继续使用');
    const id = randomUUID();
    sql
      .prepare('INSERT INTO native_assistant_reservations VALUES (?,?,?,?,?)')
      .run(id, amount, unlimited ? 1 : 0, new Date().toISOString(), Date.now() + 30 * 60000);
    return { id, amount, unlimited };
  }
  function releaseSharedBudget(reservation) {
    if (!reservation?.id) return;
    const context = nativeContext();
    const state = guardrailState(context);
    state.releases.reservations.add(reservation.id);
    state.revision++;
    if (context.leaseHeld === false) {
      state.pendingDeletes.set('reservations:' + reservation.id, ['reservations', reservation.id]);
    } else {
      current().prepare('DELETE FROM native_assistant_reservations WHERE id=?').run(reservation.id);
    }
  }
  return {
    rateLimit,
    acquireInflight,
    releaseInflight,
    hasInflight,
    reserveSharedBudget,
    releaseSharedBudget,
    sharedBudgetSnapshot,
  };
}
