import { fail } from '../validation.mjs';

const completeSql = `(EXISTS(SELECT 1 FROM slots sx WHERE sx.task_id=t.id AND sx.deleted_at IS NULL)
  AND NOT EXISTS(SELECT 1 FROM slots sx WHERE sx.task_id=t.id AND sx.deleted_at IS NULL
   AND (SELECT COUNT(*) FROM claims cx WHERE cx.slot_id=sx.id AND cx.status='approved')<sx.capacity))`;

export function taskPage(all, user, params) {
  const view = params.get('view') || 'all';
  const filter = params.get('filter') || '全部';
  const query = (params.get('q') || '').trim();
  if (!['all', 'mine', 'managed'].includes(view)) fail(400, '任务视图无效');
  if (query.length > 100) fail(400, '搜索词过长');
  const allowed =
    view === 'mine'
      ? ['全部', '未完成', '待提交', '待审核', '需修改', '已验收', '历史参与']
      : ['全部', '待认领', '进行中', '待审核', '已逾期', '已完成'];
  if (!allowed.includes(filter)) fail(400, '任务筛选无效');
  const clauses = [];
  const values = [];
  // The FROM clause is normally just `tasks t`; the "mine" view replaces it with a
  // join against the member's own claims so the planner walks that handful of rows
  // instead of scanning every task and running a correlated EXISTS for each one.
  let source = 'tasks t';
  if (view === 'all') clauses.push("t.status='active'");
  if (view === 'managed') {
    if (user.access_role === 'minister') clauses.push('1=1');
    else if (user.access_role === 'vice_minister') {
      clauses.push('t.created_by=?');
      values.push(user.id);
    } else clauses.push('1=0');
  }
  if (view === 'mine') {
    const statuses =
      {
        未完成: ['active', 'submitted', 'revision'],
        待提交: ['active'],
        待审核: ['submitted'],
        需修改: ['revision'],
        已验收: ['approved'],
      }[filter] || null;
    // Progress filters operate on current claims. History also retains withdrawn
    // claims and soft-deleted slots, then selects archived participation below.
    const history = filter === '历史参与';
    const statusSql = history
      ? ''
      : statuses
        ? `AND cm.status IN (${statuses.map(() => '?').join(',')})`
        : "AND cm.status!='withdrawn'";
    source = `tasks t JOIN (SELECT DISTINCT sm.task_id AS task_id FROM claims cm JOIN slots sm ON sm.id=cm.slot_id WHERE ${history ? '' : 'sm.deleted_at IS NULL AND'} cm.user_id=? ${statusSql}) mt ON mt.task_id=t.id`;
    // The join sits in FROM, so its placeholders must come before the WHERE ones.
    values.push(user.id, ...(statuses || []));
    if (history) {
      clauses.push(`(t.status='withdrawn' OR ${completeSql} OR EXISTS(
        SELECT 1 FROM claims ch JOIN slots sh ON sh.id=ch.slot_id
        WHERE sh.task_id=t.id AND ch.user_id=? AND ch.status='withdrawn'))`);
      values.push(user.id);
    }
  } else if (filter === '待认领') {
    clauses.push(
      "t.status='active' AND t.deadline>? AND EXISTS(SELECT 1 FROM slots sv WHERE sv.task_id=t.id AND sv.deleted_at IS NULL AND (SELECT COUNT(*) FROM claims cv WHERE cv.slot_id=sv.id AND cv.status!='withdrawn')<sv.capacity)",
    );
    values.push(new Date().toISOString());
  } else if (filter === '待审核') {
    clauses.push(
      "EXISTS(SELECT 1 FROM claims cp JOIN slots sp ON sp.id=cp.slot_id WHERE sp.task_id=t.id AND sp.deleted_at IS NULL AND cp.status='submitted')",
    );
  } else if (filter === '已逾期') {
    clauses.push(`t.status='active' AND t.deadline<? AND NOT ${completeSql}`);
    values.push(new Date().toISOString());
  } else if (filter === '已完成') clauses.push(completeSql);
  else if (filter === '进行中') clauses.push(`t.status='active' AND NOT ${completeSql}`);
  if (query) {
    clauses.push(
      `(instr(lower(t.title),lower(?))>0 OR instr(lower(t.description),lower(?))>0 OR EXISTS(SELECT 1 FROM slots sq WHERE sq.task_id=t.id AND sq.deleted_at IS NULL AND instr(lower(sq.name),lower(?))>0))`,
    );
    values.push(query, query, query);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = all(`SELECT COUNT(*) AS n FROM ${source} ${where}`, ...values)[0].n;
  const cursor = params.get('cursor');
  let cursorSql = '';
  const cursorValues = [];
  if (cursor) {
    const [date, rowid, extra] = cursor.split('|');
    if (extra || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(date || '') || !/^\d+$/.test(rowid || ''))
      fail(400, '任务游标无效');
    cursorSql = ` ${where ? 'AND' : 'WHERE'} (t.created_at<? OR (t.created_at=? AND t.rowid<?))`;
    cursorValues.push(date, date, Number(rowid));
  }
  const rows = all(
    `SELECT t.id,t.created_at,t.rowid AS sortRow FROM ${source} ${where}${cursorSql} ORDER BY t.created_at DESC,t.rowid DESC LIMIT 25`,
    ...values,
    ...cursorValues,
  );
  const selected = rows.slice(0, 24);
  const last = selected.at(-1);
  return {
    ids: selected.map((row) => row.id),
    total,
    nextCursor: rows.length > 24 && last ? `${last.created_at}|${last.sortRow}` : null,
  };
}
