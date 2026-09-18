import { canManageTask, isMinister, isTaskManager } from './permissions.mjs';

const intentPatterns = Object.freeze({
  my_work:
    /我的.{0,4}(任务|工作|待办|认领)|我有.{0,4}(任务|工作|待办)|待办|被退回|需要修改|重新提交|快到期|即将截止/,
  notifications:
    /(?:我的|有|多少|查看|最近|未读|协作台|站内).{0,6}(?:通知|消息|提醒)|(?:通知|消息|提醒).{0,6}(?:多少|未读|有哪些|查看)/,
  review_queue: /待审核|审核.{0,5}(成果|任务|几个|哪些)|谁.{0,4}(没提交|未提交)|还没提交/,
  available_tasks:
    /可认领|可以认领|能认领|空缺|还有什么任务|哪些任务|任务还缺|缺几人|缺多少人|剩余名额/,
});

const claimLabels = Object.freeze({
  active: '进行中',
  submitted: '待审核',
  revision: '退回修改',
  approved: '已验收',
});

export function detectAssistantIntents(question, context = {}) {
  const intents = [];
  for (const [intent, pattern] of Object.entries(intentPatterns)) {
    if (pattern.test(question)) intents.push(intent);
  }
  const refersToCurrentTask =
    context.taskId &&
    (/(?:这个|当前|该|本).{0,3}(?:任务|岗位)/.test(question) ||
      /(?:任务|岗位).{0,6}(?:进度|截止|名额|缺|认领|提交|审核)/.test(question) ||
      /(?:截止|名额|还缺|进度)/.test(question));
  if (refersToCurrentTask && /(这个|当前|该任务)/.test(question)) {
    const availableIndex = intents.indexOf('available_tasks');
    if (availableIndex >= 0) intents.splice(availableIndex, 1);
  }
  if (refersToCurrentTask) intents.push('current_task');
  return [...new Set(intents)];
}

function source(id, title, href, generatedAt) {
  return { id, title, kind: 'live', updatedAt: generatedAt, href };
}

function action(id, label, href) {
  return { id, label, href };
}

function taskContext({ get, all }, user, taskId) {
  const task = get('SELECT id,title,status,deadline,created_by FROM tasks WHERE id=?', taskId);
  if (!task) return null;
  const slots = all(
    `SELECT s.id,s.name,s.capacity,
      (SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status!='withdrawn') AS filled,
      (SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status='approved') AS approved
     FROM slots s WHERE s.task_id=? AND s.deleted_at IS NULL ORDER BY s.rowid`,
    task.id,
  );
  const mine = all(
    `SELECT c.status,s.name AS slot FROM claims c JOIN slots s ON s.id=c.slot_id
     WHERE s.task_id=? AND c.user_id=? AND c.status!='withdrawn' AND s.deleted_at IS NULL
     ORDER BY c.created_at`,
    task.id,
    user.id,
  ).map((item) => ({ slot: item.slot, status: claimLabels[item.status] || item.status }));
  const manageable = canManageTask(user, task);
  const pendingReview = manageable
    ? get(
        `SELECT COUNT(*) AS n FROM claims c JOIN slots s ON s.id=c.slot_id
         WHERE s.task_id=? AND c.status='submitted' AND s.deleted_at IS NULL`,
        task.id,
      ).n
    : undefined;
  const outstanding = manageable
    ? all(
        `SELECT COALESCE(NULLIF(u.nickname,''),u.name) AS member,s.name AS slot,c.status
         FROM claims c JOIN slots s ON s.id=c.slot_id JOIN users u ON u.id=c.user_id
         WHERE s.task_id=? AND c.status IN ('active','revision') AND s.deleted_at IS NULL
         ORDER BY s.rowid,c.created_at LIMIT 30`,
        task.id,
      ).map((item) => ({
        member: item.member,
        slot: item.slot,
        status: claimLabels[item.status] || item.status,
      }))
    : undefined;
  const complete = slots.length > 0 && slots.every((slot) => slot.approved >= slot.capacity);
  return {
    id: task.id,
    title: task.title,
    status:
      task.status === 'withdrawn'
        ? '已撤回'
        : complete
          ? '已完成'
          : Date.parse(task.deadline) < Date.now()
            ? '已逾期'
            : '进行中',
    deadline: task.deadline,
    capacity: slots.reduce((total, slot) => total + slot.capacity, 0),
    filled: slots.reduce((total, slot) => total + slot.filled, 0),
    slots: slots.map((slot) => ({
      name: slot.name,
      capacity: slot.capacity,
      filled: slot.filled,
      approved: slot.approved,
      remaining: Math.max(0, slot.capacity - slot.filled),
    })),
    myClaims: mine,
    ...(pendingReview === undefined ? {} : { pendingReview, outstanding }),
  };
}

function myWork({ all }, user) {
  const items = all(
    `SELECT t.id AS taskId,t.title,t.status AS taskStatus,t.deadline,s.name AS slot,c.status,c.updated_at AS updatedAt
     FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
     WHERE c.user_id=? AND c.status!='withdrawn' AND s.deleted_at IS NULL
     ORDER BY CASE c.status WHEN 'revision' THEN 0 WHEN 'active' THEN 1 WHEN 'submitted' THEN 2 ELSE 3 END,
       t.deadline LIMIT 20`,
    user.id,
  ).map((item) => ({
    ...item,
    status: claimLabels[item.status] || item.status,
    taskStatus: item.taskStatus === 'withdrawn' ? '已撤回' : '进行中',
  }));
  return {
    pending: items.filter((item) => item.status !== '已验收'),
    recentlyApproved: items.filter((item) => item.status === '已验收').slice(0, 5),
  };
}

function notifications({ get, all }, user) {
  return {
    unread: get(
      'SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL',
      user.id,
    ).n,
    recentUnread: all(
      `SELECT title,task_id AS taskId,created_at AS createdAt FROM notifications
       WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5`,
      user.id,
    ),
  };
}

function reviewQueue({ all }, user) {
  if (!isTaskManager(user)) return { authorized: false, tasks: [] };
  const rows = all(
    `SELECT t.id AS taskId,t.title,s.name AS slot,COALESCE(NULLIF(u.nickname,''),u.name) AS member,
      c.status,t.deadline
     FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
       JOIN users u ON u.id=c.user_id
     WHERE c.status IN ('active','revision','submitted') AND s.deleted_at IS NULL AND t.status='active'
       AND (?=1 OR t.created_by=?)
     ORDER BY CASE c.status WHEN 'submitted' THEN 0 WHEN 'revision' THEN 1 ELSE 2 END,t.deadline
     LIMIT 40`,
    isMinister(user) ? 1 : 0,
    user.id,
  );
  return {
    authorized: true,
    pendingReview: rows
      .filter((row) => row.status === 'submitted')
      .map((row) => ({ ...row, status: claimLabels[row.status] })),
    notSubmitted: rows
      .filter((row) => ['active', 'revision'].includes(row.status))
      .map((row) => ({ ...row, status: claimLabels[row.status] })),
  };
}

function availableTasks({ all }, user) {
  const slots = all(
    `SELECT t.id AS taskId,t.title,t.deadline,s.id AS slotId,s.name AS slot,
      s.capacity,
      (SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status!='withdrawn') AS filled
     FROM tasks t JOIN slots s ON s.task_id=t.id AND s.deleted_at IS NULL
     WHERE t.status='active' AND t.deadline>?
       AND NOT EXISTS (SELECT 1 FROM claims mine WHERE mine.slot_id=s.id AND mine.user_id=? AND mine.status!='withdrawn')
       AND s.capacity>(SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status!='withdrawn')
     ORDER BY t.deadline,s.rowid LIMIT 40`,
    new Date().toISOString(),
    user.id,
  );
  const tasks = new Map();
  for (const slot of slots) {
    if (!tasks.has(slot.taskId))
      tasks.set(slot.taskId, {
        taskId: slot.taskId,
        title: slot.title,
        deadline: slot.deadline,
        remaining: 0,
        availableSlots: [],
      });
    const task = tasks.get(slot.taskId);
    const remaining = slot.capacity - slot.filled;
    task.remaining += remaining;
    task.availableSlots.push({ name: slot.slot, remaining });
  }
  return [...tasks.values()].slice(0, 10);
}

export function collectAssistantContext(database, user, question, pageContext = {}) {
  const intents = detectAssistantIntents(question, pageContext);
  const generatedAt = new Date().toISOString();
  const data = {};
  const sources = [];
  const actions = [];

  if (intents.includes('my_work')) {
    data.myWork = myWork(database, user);
    sources.push(source('LIVE-MY-WORK', '我的工作实时数据', '#mine', generatedAt));
    actions.push(action('OPEN-MY-WORK', '查看我的工作', '#mine'));
  }
  if (intents.includes('notifications')) {
    data.notifications = notifications(database, user);
    sources.push(source('LIVE-NOTIFICATIONS', '我的通知实时数据', '#notifications', generatedAt));
    actions.push(action('OPEN-NOTIFICATIONS', '查看通知', '#notifications'));
  }
  if (intents.includes('review_queue')) {
    data.reviewQueue = reviewQueue(database, user);
    if (!isTaskManager(user)) data.myWork = myWork(database, user);
    sources.push(
      source(
        'LIVE-REVIEW-QUEUE',
        isTaskManager(user) ? '有权管理的待审核成果' : '我的成果状态',
        isTaskManager(user) ? '#review' : '#mine',
        generatedAt,
      ),
    );
    actions.push(
      action(
        'OPEN-REVIEW-QUEUE',
        isTaskManager(user) ? '查看成果审核' : '查看我的工作',
        isTaskManager(user) ? '#review' : '#mine',
      ),
    );
  }
  if (intents.includes('available_tasks')) {
    data.availableTasks = availableTasks(database, user);
    sources.push(source('LIVE-TASK-HALL', '任务大厅实时空缺', '#all', generatedAt));
    actions.push(action('OPEN-TASK-HALL', '查看任务大厅', '#all'));
  }
  if (intents.includes('current_task')) {
    const task = taskContext(database, user, pageContext.taskId);
    if (task) {
      data.currentTask = task;
      const href = '#task/' + task.id;
      sources.push(source('LIVE-CURRENT-TASK', `当前任务：${task.title}`, href, generatedAt));
      actions.push(action('OPEN-CURRENT-TASK', '查看当前任务', href));
    }
  }

  return {
    intents,
    data,
    sources,
    actions: actions.filter(
      (item, index, list) => list.findIndex((candidate) => candidate.href === item.href) === index,
    ),
    liveContext: Object.keys(data).length
      ? `查询时间：${generatedAt}\n${JSON.stringify(data)}`
      : '',
  };
}
