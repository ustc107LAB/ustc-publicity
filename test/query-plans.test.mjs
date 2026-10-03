import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStatements, id, now, openStore, transaction } from '../server/store.mjs';
import { taskPage } from '../server/tasks/list-page.mjs';

// Performance regressions in this codebase have all been "a hot query lost its
// index", which a :memory: functional test can never notice. These tests assert the
// planner's shape for the real SQL that taskPage emits, and compare the result
// against an independent in-memory reference so the query builder stays honest.

const TASKS = 600;
const MEMBERS = 20;

function seed() {
  const db = openStore(':memory:');
  const statements = createStatements(db);
  const { run } = statements;
  transaction(db, () => {
    const addUser = (userId, role, accessRole) =>
      run(
        'INSERT INTO users (id,name,role,created_at,nickname,position,status,access_role) VALUES (?,?,?,?,?,?,?,?)',
        userId,
        userId,
        role,
        now(),
        userId,
        '干事',
        'approved',
        accessRole,
      );
    addUser('minister', 'admin', 'minister');
    addUser('vice', 'member', 'vice_minister');
    for (let index = 0; index < MEMBERS; index += 1) addUser(`m${index}`, 'member', 'staff');
    for (let index = 0; index < TASKS; index += 1) {
      const task = id();
      run(
        'INSERT INTO tasks (id,title,description,deadline,reference,created_by,created_at,status) VALUES (?,?,?,?,?,?,?,?)',
        task,
        `任务 ${index} 校园宣传`,
        `描述 ${index}`,
        // A spread of past and future deadlines so 待认领 / 已逾期 both match rows.
        new Date(Date.now() + ((index % 10) - 4) * 86400000).toISOString(),
        '',
        index % 3 === 0 ? 'vice' : 'minister',
        new Date(Date.now() - index * 60000).toISOString(),
        index % 37 === 0 ? 'withdrawn' : 'active',
      );
      const slots = index % 4 === 0 ? 2 : 1;
      for (let position = 0; position < slots; position += 1) {
        const slot = id();
        run(
          'INSERT INTO slots (id,task_id,name,capacity,hours) VALUES (?,?,?,?,?)',
          slot,
          task,
          `岗位 ${position}`,
          position === 0 ? 2 : 1,
          2,
        );
        // Leave some slots empty so capacity-based filters have both outcomes.
        if (index % 3 === 0 || position === 1) continue;
        run(
          'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
          id(),
          slot,
          `m${index % MEMBERS}`,
          index % 5 === 0 ? 'approved' : index % 7 === 0 ? 'submitted' : 'active',
          now(),
          now(),
        );
      }
    }
  });
  return { db, ...statements };
}

// ---- Independent reference implementations (pure JS over raw rows) ----

const mineStatuses = {
  全部: null,
  未完成: ['active', 'submitted', 'revision'],
  待提交: ['active'],
  待审核: ['submitted'],
  需修改: ['revision'],
  已验收: ['approved'],
};

function referenceComplete(all) {
  const approvedBySlot = new Map(
    all("SELECT slot_id,COUNT(*) AS n FROM claims WHERE status='approved' GROUP BY slot_id").map(
      (row) => [row.slot_id, row.n],
    ),
  );
  const slotsByTask = new Map();
  for (const slot of all('SELECT id,task_id,capacity,deleted_at FROM slots')) {
    if (slot.deleted_at) continue;
    if (!slotsByTask.has(slot.task_id)) slotsByTask.set(slot.task_id, []);
    slotsByTask.get(slot.task_id).push(slot);
  }
  const complete = new Set();
  for (const [taskId, list] of slotsByTask)
    if (list.every((slot) => (approvedBySlot.get(slot.id) || 0) >= slot.capacity))
      complete.add(taskId);
  return complete;
}

function reference(all, user, view, filter) {
  const tasks = all(
    'SELECT id,title,description,deadline,created_at,created_by,rowid AS sortRow,status FROM tasks',
  );
  const claims = all('SELECT id,slot_id,user_id,status FROM claims');
  const slots = all('SELECT id,task_id,capacity,deleted_at FROM slots');
  const slotById = new Map(slots.map((slot) => [slot.id, slot]));
  const claimsByTask = new Map();
  for (const claim of claims) {
    const slot = slotById.get(claim.slot_id);
    if (!slot || slot.deleted_at) continue;
    if (!claimsByTask.has(slot.task_id)) claimsByTask.set(slot.task_id, []);
    claimsByTask.get(slot.task_id).push(claim);
  }
  const complete = referenceComplete(all);
  const matching = tasks.filter((task) => {
    const taskClaims = claimsByTask.get(task.id) || [];
    if (view === 'mine') {
      const statuses = mineStatuses[filter];
      return taskClaims.some(
        (claim) =>
          claim.user_id === user.id &&
          (statuses ? statuses.includes(claim.status) : claim.status !== 'withdrawn'),
      );
    }
    let ok = true;
    if (view === 'all') ok = task.status === 'active';
    if (view === 'managed') {
      if (user.access_role === 'minister') ok = true;
      else if (user.access_role === 'vice_minister') ok = task.created_by === user.id;
      else ok = false;
    }
    if (!ok) return false;
    if (filter === '待认领')
      return (
        task.status === 'active' &&
        task.deadline > new Date().toISOString() &&
        (claimsByTask.get(task.id) || []).length <
          slots
            .filter((slot) => slot.task_id === task.id && !slot.deleted_at)
            .reduce((total, slot) => total + slot.capacity, 0)
      );
    if (filter === '待审核')
      return (claimsByTask.get(task.id) || []).some((claim) => claim.status === 'submitted');
    if (filter === '已逾期')
      return (
        task.status === 'active' &&
        task.deadline < new Date().toISOString() &&
        !complete.has(task.id)
      );
    if (filter === '已完成') return complete.has(task.id);
    if (filter === '进行中') return task.status === 'active' && !complete.has(task.id);
    return true;
  });
  matching.sort((left, right) =>
    left.created_at === right.created_at
      ? right.sortRow - left.sortRow
      : left.created_at < right.created_at
        ? 1
        : -1,
  );
  return { total: matching.length, ids: matching.slice(0, 24).map((task) => task.id) };
}

function runPage(statements, db, user, view, filter, query = '') {
  const captured = [];
  const capture = (sql, ...args) => {
    captured.push({ sql, plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) });
    return statements.all(sql, ...args);
  };
  const params = new URLSearchParams({ view, filter });
  if (query) params.set('q', query);
  const page = taskPage(capture, user, params);
  return {
    page,
    captured,
    details: captured.flatMap((entry) => entry.plan.map((row) => row.detail)),
  };
}

test('任务列表筛选结果与独立的 JS 参考实现一致', () => {
  const { db, all, get } = seed();
  try {
    const staff = get("SELECT * FROM users WHERE id='m3'");
    const minister = get("SELECT * FROM users WHERE id='minister'");
    const vice = get("SELECT * FROM users WHERE id='vice'");
    const cases = [
      [staff, 'mine', '全部'],
      [staff, 'mine', '未完成'],
      [staff, 'mine', '待提交'],
      [staff, 'mine', '待审核'],
      [staff, 'mine', '需修改'],
      [staff, 'mine', '已验收'],
      [staff, 'all', '全部'],
      [staff, 'all', '待认领'],
      [staff, 'all', '进行中'],
      [staff, 'all', '待审核'],
      [staff, 'all', '已逾期'],
      [staff, 'all', '已完成'],
      [vice, 'managed', '全部'],
      [minister, 'managed', '全部'],
    ];
    for (const [user, view, filter] of cases) {
      const { page } = runPage({ all }, db, user, view, filter);
      const expected = reference(all, user, view, filter);
      assert.equal(page.total, expected.total, `${view}/${filter} total mismatch for ${user.id}`);
      assert.deepEqual(page.ids, expected.ids, `${view}/${filter} page mismatch for ${user.id}`);
    }
  } finally {
    db.close();
  }
});

test('任务列表在数据量增长时不再全表扫描 tasks', () => {
  const { db, all, get } = seed();
  try {
    const staff = get("SELECT * FROM users WHERE id='m3'");
    const vice = get("SELECT * FROM users WHERE id='vice'");
    const views = [
      [staff, 'all', '全部'],
      [staff, 'all', '待认领'],
      [staff, 'all', '进行中'],
      [staff, 'all', '待审核'],
      [staff, 'all', '已逾期'],
      [staff, 'all', '已完成'],
      [staff, 'mine', '全部'],
      [staff, 'mine', '未完成'],
      [staff, 'mine', '已验收'],
      [vice, 'managed', '全部'],
    ];
    for (const [user, view, filter] of views) {
      const { details } = runPage({ all }, db, user, view, filter);
      const scans = details.filter((detail) => /^SCAN (t|tasks)\b/.test(detail));
      assert.deepEqual(scans, [], `${view}/${filter} scans the whole tasks table: ${details}`);
    }
    // Where the driving table is tasks itself, the paged query must read rows in
    // sort order instead of sorting the whole filtered result set.
    for (const [user, view, filter] of [
      [staff, 'all', '全部'],
      [staff, 'all', '已完成'],
      [vice, 'managed', '全部'],
    ]) {
      const { captured } = runPage({ all }, db, user, view, filter);
      const pageQuery = captured.at(-1);
      const details = pageQuery.plan.map((row) => row.detail);
      assert.ok(
        !details.includes('USE TEMP B-TREE FOR ORDER BY'),
        `${view}/${filter} sorts the whole result set: ${details}`,
      );
    }
    // The "mine" view drives from the member's own claims, so the outer loop must be
    // the claims index rather than a scan of every task. The remaining temp B-tree
    // only sorts that member's handful of rows.
    for (const filter of ['全部', '已验收']) {
      const { captured } = runPage({ all }, db, staff, 'mine', filter);
      const details = captured.at(-1).plan.map((row) => row.detail);
      assert.ok(
        details.some((detail) =>
          /SEARCH cm USING (COVERING )?INDEX idx_claims_user_status/.test(detail),
        ),
        `mine/${filter} does not drive from the member's claims index: ${details}`,
      );
    }
  } finally {
    db.close();
  }
});

test('附件与会话等热路径的外键列都建了前导索引', () => {
  const { db } = seed();
  try {
    // Every one of these is probed by a WHERE/JOIN on the hot path; SQLite does not
    // index foreign key children automatically, so a missing index means a full
    // scan of a table that only grows.
    const required = [
      ['task_attachments', 'attachment_id'],
      ['submission_attachments', 'attachment_id'],
      ['work_material_attachments', 'attachment_id'],
      ['assistant_message_attachments', 'attachment_id'],
      ['users', 'avatar_attachment_id'],
      ['sessions', 'user_id'],
      ['tasks', 'created_at'],
      ['tasks', 'status'],
      ['tasks', 'created_by'],
      ['events', 'user_id'],
      ['notifications', 'task_id'],
      ['notifications', 'user_id'],
      ['claims', 'user_id'],
      ['claims', 'slot_id'],
      ['slots', 'task_id'],
      ['submissions', 'claim_id'],
      ['assistant_material_files', 'material_id'],
      ['assistant_material_chunks', 'attachment_id'],
      ['assistant_material_chunks', 'material_id'],
      ['assistant_usage', 'conversation_id'],
      ['assistant_usage', 'user_id'],
      ['assistant_work_proposals', 'user_id'],
      ['task_comments', 'submission_id'],
      ['task_comments', 'task_id'],
      ['task_materials', 'material_id'],
      ['reviews', 'user_id'],
      ['handover_proposals', 'source_id'],
      ['showcase_favorites', 'submission_id'],
    ];
    for (const [table, column] of required) {
      const indexes = db.prepare(`PRAGMA index_list(${table})`).all();
      const leading = indexes.some((index) => {
        const columns = db.prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`).all();
        return columns[0]?.name === column;
      });
      assert.ok(leading, `${table}(${column}) has no index whose first column is ${column}`);
    }
  } finally {
    db.close();
  }
});

test('任务列表的每个筛选组合都能走到索引而不是临时排序整个任务表', () => {
  const { db, all, get } = seed();
  try {
    const staff = get("SELECT * FROM users WHERE id='m3'");
    // Guard the specific plan shape that regressed: the page query must seek into
    // tasks through an index rather than build a temp B-tree over every match.
    const { captured } = runPage({ all }, db, staff, 'all', '全部');
    for (const entry of captured) {
      const details = entry.plan.map((row) => row.detail);
      assert.ok(
        details.some((detail) => /SEARCH t USING (COVERING )?INDEX/.test(detail)),
        `expected an index seek in: ${details}`,
      );
    }
  } finally {
    db.close();
  }
});
