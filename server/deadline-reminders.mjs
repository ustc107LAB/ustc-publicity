import { transaction } from './store.mjs';
import { notify } from './notifications.mjs';

// GET /api/tasks asks for a compensating scan so reminders do not depend on the
// background timer alone. Without a throttle every single list load repeated the
// whole scan; a short per-scope window keeps the documented behaviour at a
// fraction of the cost, and the 15 minute timer still owns the normal case.
const DEFAULT_REQUEST_SCAN_INTERVAL_MS = 60 * 1000;
const MAX_TRACKED_SCOPES = 512;
// Quiet hours only defer reminders. Once they end, a bounded lookback catches
// deadlines that passed while reminders were paused without waking ancient tasks.
const OVERDUE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

function isQuiet(preference, beijingTime) {
  const start = preference.quiet_start;
  const end = preference.quiet_end;
  if (!start || !end || start === end) return false;
  return start < end
    ? beijingTime >= start && beijingTime < end
    : beijingTime >= start || beijingTime < end;
}

function thresholdFor(deadline, reminderMode) {
  const remainingHours = (Date.parse(deadline) - Date.now()) / 3600000;
  if (remainingHours <= 24) return 24;
  if (reminderMode === 'all' && remainingHours <= 48) return 48;
  return 0;
}

// One exact-key lookup per recipient with pending candidates, instead of the
// previous query per candidate user with a broad LIKE scan. Deleted rows keep
// their dedupe_key on purpose, so an exact match still suppresses re-creation.
function existingKeys(all, userId, keys) {
  const rows = all(
    `SELECT dedupe_key FROM notifications WHERE user_id=? AND dedupe_key IN (${keys
      .map(() => '?')
      .join(',')})`,
    userId,
    ...keys,
  );
  return new Set(rows.map((row) => row.dedupe_key));
}

export function createDeadlineReminderService({
  db,
  all,
  run,
  intervalMs = 15 * 60 * 1000,
  requestScanIntervalMs = DEFAULT_REQUEST_SCAN_INTERVAL_MS,
  startupScan = true,
}) {
  const lastScanAt = new Map();

  // This used to be one autocommit INSERT per reminder, and every autocommit was
  // an fsync of the WAL. Batching turns a scan into a single commit.
  function writeAll(payloads) {
    if (!db) {
      for (const payload of payloads) notify(run, payload);
      return;
    }
    transaction(db, () => {
      for (const payload of payloads) notify(run, payload);
    });
  }

  function markScanned(scope) {
    if (lastScanAt.size >= MAX_TRACKED_SCOPES) {
      const oldest = [...lastScanAt.entries()]
        .sort((left, right) => left[1] - right[1])
        .slice(0, MAX_TRACKED_SCOPES / 2);
      for (const [key] of oldest) lastScanAt.delete(key);
    }
    lastScanAt.set(scope, Date.now());
  }

  // Pure in-memory candidate selection: read the rows, decide what is due, and
  // defer the digest body (and every write) until the dedupe check has run.
  function collect(userId) {
    const nowMs = Date.now();
    const beijingNow = new Date(nowMs + 8 * 3600000).toISOString();
    const beijingTime = beijingNow.slice(11, 16);
    const overdueSince = new Date(nowMs - OVERDUE_LOOKBACK_MS).toISOString();
    const tasks = all(
      `SELECT DISTINCT c.user_id,t.id,t.title,t.deadline,COALESCE(p.deadline_mode,'all') AS reminder_mode,
       COALESCE(p.quiet_start,'') AS quiet_start,COALESCE(p.quiet_end,'') AS quiet_end
       FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
       JOIN users u ON u.id=c.user_id
       LEFT JOIN notification_preferences p ON p.user_id=c.user_id
       WHERE (? IS NULL OR c.user_id=?) AND c.status IN ('active','revision')
        AND t.status='active' AND t.deadline>? AND u.status='approved'
        AND COALESCE(p.deadline_mode,'all')!='off'`,
      userId,
      userId,
      overdueSince,
    );
    const stages = all(
      `SELECT c.user_id,t.id,t.title,s.id AS slot_id,s.name AS slot_name,s.stage_deadline AS deadline,COALESCE(p.deadline_mode,'all') AS reminder_mode,
       COALESCE(p.quiet_start,'') AS quiet_start,COALESCE(p.quiet_end,'') AS quiet_end
       FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
       JOIN users u ON u.id=c.user_id
       LEFT JOIN notification_preferences p ON p.user_id=c.user_id
       WHERE (? IS NULL OR c.user_id=?) AND c.status IN ('active','revision')
        AND t.status='active' AND s.deleted_at IS NULL AND s.stage_deadline>?
        AND u.status='approved' AND COALESCE(p.deadline_mode,'all')!='off'`,
      userId,
      userId,
      overdueSince,
    );
    const digestUsers = all(
      `SELECT u.id,p.quiet_start,p.quiet_end FROM users u JOIN notification_preferences p ON p.user_id=u.id
      WHERE (? IS NULL OR u.id=?) AND u.status='approved' AND p.daily_digest=1`,
      userId,
      userId,
    );
    if (!tasks.length && !stages.length && !digestUsers.length) return [];
    const candidates = [];
    for (const task of tasks) {
      if (isQuiet(task, beijingTime)) continue;
      const threshold = thresholdFor(task.deadline, task.reminder_mode);
      if (!threshold) continue;
      const remainingHours = (Date.parse(task.deadline) - nowMs) / 3600000;
      const content =
        remainingHours > 0
          ? `《${task.title}》将在约 ${Math.max(1, Math.ceil(remainingHours))} 小时后截止，请及时提交成果。`
          : `《${task.title}》已截止，请尽快提交成果。`;
      candidates.push({
        counted: true,
        userId: task.user_id,
        dedupeKey: 'deadline:' + task.id + ':' + task.user_id + ':' + threshold,
        build: () => ({
          userId: task.user_id,
          taskId: task.id,
          type: 'deadline',
          title: '任务即将截止',
          content,
          dedupeKey: 'deadline:' + task.id + ':' + task.user_id + ':' + threshold,
        }),
      });
    }
    for (const stage of stages) {
      if (isQuiet(stage, beijingTime)) continue;
      const threshold = thresholdFor(stage.deadline, stage.reminder_mode);
      if (!threshold) continue;
      const remainingHours = (Date.parse(stage.deadline) - nowMs) / 3600000;
      const content =
        remainingHours > 0
          ? `《${stage.title}》的「${stage.slot_name}」阶段目标将在约 ${Math.max(1, Math.ceil(remainingHours))} 小时后到期。`
          : `《${stage.title}》的「${stage.slot_name}」阶段目标已到期，请尽快提交成果。`;
      candidates.push({
        counted: true,
        userId: stage.user_id,
        dedupeKey: `stage:${stage.slot_id}:${stage.user_id}:${threshold}`,
        build: () => ({
          userId: stage.user_id,
          taskId: stage.id,
          type: 'deadline',
          title: '岗位阶段目标即将到期',
          content,
          dedupeKey: `stage:${stage.slot_id}:${stage.user_id}:${threshold}`,
        }),
      });
    }
    const today = beijingNow.slice(0, 10);
    for (const recipient of digestUsers) {
      if (isQuiet(recipient, beijingTime)) continue;
      const dedupeKey = `daily-digest:${recipient.id}:${today}`;
      candidates.push({
        // Digests were never part of the returned count; keep that contract.
        counted: false,
        userId: recipient.id,
        dedupeKey,
        build: () => {
          const summary = getDigest(all, recipient.id);
          if (!summary.total) return null;
          return {
            userId: recipient.id,
            type: 'daily-digest',
            title: '今日工作摘要',
            content: `在手 ${summary.active} 项，需修改 ${summary.revision} 项，待审核 ${summary.submitted} 项。`,
            dedupeKey,
          };
        },
      });
    }
    return candidates;
  }

  function enqueue(userId = null) {
    const candidates = collect(userId);
    markScanned(userId ?? '*');
    if (!candidates.length) return 0;
    const byUser = new Map();
    for (const candidate of candidates) {
      let group = byUser.get(candidate.userId);
      if (!group) byUser.set(candidate.userId, (group = []));
      group.push(candidate);
    }
    const pending = [];
    for (const [owner, group] of byUser) {
      const existing = existingKeys(
        all,
        owner,
        group.map((candidate) => candidate.dedupeKey),
      );
      for (const candidate of group)
        if (!existing.has(candidate.dedupeKey)) pending.push(candidate);
    }
    const payloads = [];
    let created = 0;
    for (const candidate of pending) {
      const payload = candidate.build();
      if (!payload) continue;
      payloads.push(payload);
      if (candidate.counted) created += 1;
    }
    if (payloads.length) writeAll(payloads);
    return created;
  }

  // Request-path variant: a list load only compensates a scan that is already
  // stale for that scope, so opening the task list repeatedly is cheap.
  function enqueueIfStale(userId = null) {
    const scope = userId ?? '*';
    const window = Math.max(0, Number(requestScanIntervalMs) || 0);
    const previous = lastScanAt.get(scope);
    if (previous !== undefined && Date.now() - previous < window) return 0;
    return enqueue(userId);
  }

  // The native runtime composes a fresh app for every request, and read-only
  // requests discard these writes. Callers skip the startup scan there and keep
  // the per-user compensating scan on the task list instead.
  if (startupScan) enqueue();
  const timer = setInterval(
    () => {
      try {
        enqueue();
      } catch (error) {
        console.error(
          JSON.stringify({
            type: 'deadline_reminders',
            status: 'failed',
            error: error?.message || String(error),
          }),
        );
      }
    },
    Math.max(60000, Number(intervalMs) || 15 * 60 * 1000),
  );
  timer.unref?.();
  return { enqueue, enqueueIfStale, close: () => clearInterval(timer) };
}

function getDigest(all, userId) {
  const rows = all(
    `SELECT c.status,COUNT(*) AS count FROM claims c
    JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
    WHERE c.user_id=? AND t.status='active' AND c.status IN ('active','revision','submitted')
    GROUP BY c.status`,
    userId,
  );
  const summary = { active: 0, revision: 0, submitted: 0 };
  for (const row of rows) summary[row.status] = row.count;
  return { ...summary, total: summary.active + summary.revision + summary.submitted };
}
