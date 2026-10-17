import { canManageTask, isMinister, isTaskManager } from './permissions.mjs';
import { memberSubmissionHistory, myTaskHistory } from './assistant-history.mjs';
import { taskState } from './tasks/domain.mjs';
import { mySemesterReport, semesterModelContext } from './assistant-semester.mjs';

const TOOL_TASK_ID = /^[a-f0-9-]{36}$/i;

export const ASSISTANT_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'query_my_semester',
      description:
        '查询当前账号本学期的全部贡献统计和事项；学期按北京时间2月至7月、8月至次年1月划分。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_my_work',
      description: '查询当前登录成员自己的在手任务、待办、被退回修改和最近验收的工作',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_my_history',
      description: '查询当前登录成员自己过去认领的任务、提交与验收时间、累计验收工时',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_member_submissions',
      description: '按成员姓名、昵称或学号查询当前登录账号有权查看的成果提交记录与附件名称',
      parameters: {
        type: 'object',
        properties: {
          memberName: { type: 'string', description: '用户问题中明确提到的成员姓名、昵称或学号' },
        },
        required: ['memberName'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_notifications',
      description: '查询当前成员的未读站内通知数量和最近几条未读通知',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_available_tasks',
      description: '查询任务大厅中当前成员仍可认领的任务、岗位和剩余名额',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_review_queue',
      description: '查询待审核成果和尚未提交的成员；数据已按当前账号职务过滤',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_current_task',
      description: '查询指定任务（通常是用户正在浏览的任务）的实时进度、名额和当前成员的认领状态',
      parameters: {
        type: 'object',
        properties: { taskId: { type: 'string', description: '任务编号（UUID）' } },
        required: ['taskId'],
        additionalProperties: false,
      },
    },
  },
]);

const intentPatterns = Object.freeze({
  my_work:
    /我的.{0,4}(任务|工作|待办|认领)|我有.{0,4}(任务|工作|待办)|(?:整理|安排|梳理).{0,8}(?:本周|这周|本星期|今天|今日).{0,4}(?:工作|任务)|待办|被退回|需要修改|重新提交|快到期|即将截止/,
  my_history:
    /(?:我|本人|自己).{0,16}(?:做过|干过|干了|做了|参与过|参与了|历史|以前|过去|工时|累计|完成过)|(?:今年|去年|本月|上个?月|20\d{2}年).{0,12}(?:我|本人|自己).{0,12}(?:任务|工作|工时|成果)|历史任务|个人工时|累计工时|工作记录|工作总结/,
  member_submissions:
    /(?:上传|提交|交付).{0,6}(?:什么|哪些|哪份).{0,5}(?:成果|作品|附件)|(?:同学|成员).{0,12}(?:成果|作品)|(?:成果|作品).{0,8}(?:同学|成员)|(?:提交|上传|交付).{0,5}(?:什么|哪些|哪份)(?:[？?]|$)/,
  notifications:
    /(?:我的|有|多少|查看|最近|未读|协作台|站内).{0,6}(?:通知|消息|提醒)|(?:通知|消息|提醒).{0,6}(?:多少|未读|有哪些|查看)/,
  review_queue:
    /待审核|等.{0,3}审核|审核.{0,5}(成果|任务|几个|哪些)|谁.{0,4}(没提交|未提交)|还没提交/,
  available_tasks:
    /可认领|可以认领|能认领|空缺|还有什么任务|哪些任务|任务还缺|缺几人|缺多少人|剩余名额/,
});

const claimLabels = Object.freeze({
  active: '进行中',
  submitted: '待审核',
  revision: '退回修改',
  approved: '已验收',
});

export function isWorkflowInstruction(question) {
  return /(?:如何|怎么|怎样).{0,10}(?:提交|上传|交付|审核)/.test(question);
}

export function detectAssistantIntents(question, context = {}) {
  if (
    /(?:本|这)(?:个)?学期/.test(question) &&
    /总结|盘点|回顾|(?:我|本人|自己).{0,8}(?:做|参与|工作|任务|工时|成果)/.test(question)
  )
    return ['my_semester'];
  const intents = [];
  for (const [intent, pattern] of Object.entries(intentPatterns)) {
    // Instructions about submitting/reviewing are knowledge questions, not history lookups.
    if (['member_submissions', 'review_queue'].includes(intent) && isWorkflowInstruction(question))
      continue;
    if (pattern.test(question)) intents.push(intent);
  }
  if (
    intents.includes('my_history') &&
    !/(可认领|能认领|可以认领|空缺|剩余名额|还缺)/.test(question)
  ) {
    const availableIndex = intents.indexOf('available_tasks');
    if (availableIndex >= 0) intents.splice(availableIndex, 1);
  }
  if (intents.includes('my_history') && !/(待办|进行中|现在|当前|还没)/.test(question)) {
    const workIndex = intents.indexOf('my_work');
    if (workIndex >= 0) intents.splice(workIndex, 1);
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
      (SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status='approved') AS approved,
      (SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status='submitted') AS submitted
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
  const capacity = slots.reduce((total, slot) => total + slot.capacity, 0);
  const filled = slots.reduce((total, slot) => total + slot.filled, 0);
  return {
    id: task.id,
    title: task.title,
    ...taskState(task, {
      complete,
      capacity,
      filled,
      pending: slots.some((slot) => slot.submitted),
    }),
    deadline: task.deadline,
    capacity,
    filled,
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
  if (intents.includes('my_semester')) {
    const result = executeAssistantToolCall(
      database,
      user,
      'query_my_semester',
      {},
      pageContext,
      question,
    );
    data[result.key] = result.data;
    sources.push(result.source);
    actions.push(result.action);
  }

  if (intents.includes('my_work')) {
    data.myWork = myWork(database, user);
    sources.push(source('LIVE-MY-WORK', '我的工作实时数据', '#mine', generatedAt));
    actions.push(action('OPEN-MY-WORK', '查看我的工作', '#mine'));
  }
  if (intents.includes('my_history')) {
    data.myHistory = myTaskHistory(database, user, question);
    sources.push(source('LIVE-MY-HISTORY', '我的历史任务与验收工时', '#mine', generatedAt));
    actions.push(action('OPEN-MY-HISTORY', '查看我的工作', '#mine'));
  }
  if (intents.includes('member_submissions')) {
    data.memberSubmissions = memberSubmissionHistory(database, user, question);
    sources.push(
      source('LIVE-MEMBER-SUBMISSIONS', '当前账号可见的成员成果记录', '#all', generatedAt),
    );
    for (const result of data.memberSubmissions.records.slice(0, 4))
      actions.push(
        action(
          `OPEN-MEMBER-RESULT-${result.taskId}`,
          `查看任务：${result.task}`,
          `#task/${result.taskId}`,
        ),
      );
  }
  if (intents.includes('notifications')) {
    data.notifications = notifications(database, user);
    sources.push(source('LIVE-NOTIFICATIONS', '我的通知实时数据', '#notifications', generatedAt));
    actions.push(action('OPEN-NOTIFICATIONS', '查看通知中心', '#notifications'));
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
      ? `查询时间：${generatedAt}\n来源编号：${sources.map((item) => `[${item.id}] ${item.title}`).join('；')}\n${JSON.stringify(data)}`
      : '',
  };
}

// Executes one model-issued tool call against permission-scoped live data.
// Returns { key, intent, data, source, action } or null when the call is unknown
// or references an unreadable task.
export function executeAssistantToolCall(
  database,
  user,
  name,
  args,
  pageContext = {},
  question = '',
) {
  const generatedAt = new Date().toISOString();
  switch (name) {
    case 'query_my_semester': {
      const report = mySemesterReport(database, user);
      return {
        key: 'mySemester',
        intent: 'my_semester',
        data: semesterModelContext(report),
        source: source(
          'LIVE-MY-SEMESTER',
          `${report.label}完整工作记录（下载）`,
          '/api/reports/my-semester?semester=' + report.semester,
          generatedAt,
        ),
        action: action('OPEN-MY-SEMESTER', '查看我的历史参与', '#mine/history'),
      };
    }
    case 'query_my_work':
      return {
        key: 'myWork',
        intent: 'my_work',
        data: myWork(database, user),
        source: source('LIVE-MY-WORK', '我的工作实时数据', '#mine', generatedAt),
        action: action('OPEN-MY-WORK', '查看我的工作', '#mine'),
      };
    case 'query_my_history':
      return {
        key: 'myHistory',
        intent: 'my_history',
        data: myTaskHistory(database, user, question),
        source: source('LIVE-MY-HISTORY', '我的历史任务与验收工时', '#mine', generatedAt),
        action: action('OPEN-MY-HISTORY', '查看我的工作', '#mine'),
      };
    case 'query_member_submissions': {
      const memberName = typeof args?.memberName === 'string' ? args.memberName.trim() : '';
      if (!memberName || !question.includes(memberName)) return null;
      const results = memberSubmissionHistory(database, user, question);
      return {
        key: 'memberSubmissions',
        intent: 'member_submissions',
        data: results,
        source: source(
          'LIVE-MEMBER-SUBMISSIONS',
          '当前账号可见的成员成果记录',
          '#all',
          generatedAt,
        ),
        action: action('OPEN-TASK-HALL', '查看任务大厅', '#all'),
      };
    }
    case 'query_notifications':
      return {
        key: 'notifications',
        intent: 'notifications',
        data: notifications(database, user),
        source: source('LIVE-NOTIFICATIONS', '我的通知实时数据', '#notifications', generatedAt),
        action: action('OPEN-NOTIFICATIONS', '查看通知中心', '#notifications'),
      };
    case 'query_available_tasks':
      return {
        key: 'availableTasks',
        intent: 'available_tasks',
        data: availableTasks(database, user),
        source: source('LIVE-TASK-HALL', '任务大厅实时空缺', '#all', generatedAt),
        action: action('OPEN-TASK-HALL', '查看任务大厅', '#all'),
      };
    case 'query_review_queue': {
      const manager = isTaskManager(user);
      return {
        key: 'reviewQueue',
        intent: 'review_queue',
        data: manager
          ? reviewQueue(database, user)
          : { authorized: false, myWork: myWork(database, user) },
        source: source(
          'LIVE-REVIEW-QUEUE',
          manager ? '有权管理的待审核成果' : '我的成果状态',
          manager ? '#review' : '#mine',
          generatedAt,
        ),
        action: action(
          'OPEN-REVIEW-QUEUE',
          manager ? '查看成果审核' : '查看我的工作',
          manager ? '#review' : '#mine',
        ),
      };
    }
    case 'query_current_task': {
      const requested = typeof args?.taskId === 'string' ? args.taskId : '';
      const taskId = TOOL_TASK_ID.test(requested) ? requested : pageContext.taskId;
      if (!taskId) return null;
      const task = taskContext(database, user, taskId);
      if (!task) return null;
      const href = '#task/' + task.id;
      return {
        key: 'currentTask',
        intent: 'current_task',
        data: task,
        source: source('LIVE-CURRENT-TASK', `当前任务：${task.title}`, href, generatedAt),
        action: action('OPEN-CURRENT-TASK', '查看当前任务', href),
      };
    }
    default:
      return null;
  }
}

// Runs the tool calls of one model response and merges results into the same
// shape collectAssistantContext returns, so the final prompt is identical to
// the regex-routed path.
export function runAssistantToolCalls(database, user, toolCalls, pageContext = {}, question = '') {
  const generatedAt = new Date().toISOString();
  const data = {};
  const sources = [];
  const actions = [];
  const intents = [];
  const seen = new Set();
  for (const call of toolCalls.slice(0, 5)) {
    const name = call?.function?.name;
    if (!name || seen.has(name + JSON.stringify(call?.function?.arguments || ''))) continue;
    seen.add(name + JSON.stringify(call?.function?.arguments || ''));
    let args = {};
    try {
      args = JSON.parse(call.function.arguments || '{}');
    } catch {
      continue;
    }
    const result = executeAssistantToolCall(database, user, name, args, pageContext, question);
    if (!result) continue;
    data[result.key] = result.data;
    sources.push(result.source);
    actions.push(result.action);
    intents.push(result.intent);
  }
  return {
    intents,
    data,
    sources,
    actions: actions.filter(
      (item, index, list) => list.findIndex((candidate) => candidate.href === item.href) === index,
    ),
    liveContext: Object.keys(data).length
      ? `查询时间：${generatedAt}\n来源编号：${sources.map((item) => `[${item.id}] ${item.title}`).join('；')}\n${JSON.stringify(data)}`
      : '',
  };
}
