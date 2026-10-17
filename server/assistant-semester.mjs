import { currentSemester, semesterRange } from '../web/semester.js';

const statuses = {
  active: '进行中',
  submitted: '待审核',
  revision: '需修改',
  approved: '已验收',
  withdrawn: '已退出或被取消',
};
const round = (value) => Math.round(value * 100) / 100;
const inRange = (date, range, asOf) =>
  date && date >= range.start && date < range.end && date <= asOf;

// Only the authenticated account's own contributions are read. No member names,
// other authors' submission contents, credential events or event details are sent.
export function mySemesterReport({ all }, user, { semester, date = new Date() } = {}) {
  const range = semester ? semesterRange(semester) : currentSemester(date);
  const generatedAt = new Date(date).toISOString();
  const within = (date) => inRange(date, range, generatedAt);
  const tasks = new Map();
  const taskFor = (row) => {
    if (!tasks.has(row.taskId))
      tasks.set(row.taskId, {
        taskId: row.taskId,
        title: row.title,
        taskStatus: row.taskStatus === 'withdrawn' ? '任务已撤回' : '任务未撤回',
        publishedByMe: false,
        claims: [],
        reviewsByMe: 0,
        activity: [],
      });
    return tasks.get(row.taskId);
  };
  const claims = all(
    `SELECT c.id,c.status,c.created_at AS joinedAt,c.updated_at AS updatedAt,
    c.cancelled_by_task,c.cancelled_by_manager,sl.name AS slot,sl.deleted_at AS slotDeletedAt,
    t.id AS taskId,t.title,t.status AS taskStatus,
    x.id AS submissionId,x.hours,x.note,x.link,x.created_at AS submittedAt,
    r.decision,r.created_at AS reviewedAt
    FROM claims c JOIN slots sl ON sl.id=c.slot_id JOIN tasks t ON t.id=sl.task_id
    LEFT JOIN submissions x ON x.id=(SELECT id FROM submissions WHERE claim_id=c.id AND created_at<=? AND created_at<? ORDER BY version DESC LIMIT 1)
    LEFT JOIN reviews r ON r.submission_id=x.id
    WHERE c.user_id=? AND c.created_at<=? AND c.created_at<? ORDER BY c.created_at,c.id`,
    generatedAt,
    range.end,
    user.id,
    generatedAt,
    range.end,
  );
  const submissionRows = all(
    `SELECT x.claim_id AS claimId,x.created_at AS submittedAt,r.created_at AS reviewedAt
    FROM submissions x JOIN claims c ON c.id=x.claim_id LEFT JOIN reviews r ON r.submission_id=x.id
    WHERE c.user_id=? AND ((x.created_at>=? AND x.created_at<? AND x.created_at<=?) OR
      (r.created_at>=? AND r.created_at<? AND r.created_at<=?))`,
    user.id,
    range.start,
    range.end,
    generatedAt,
    range.start,
    range.end,
    generatedAt,
  );
  const touchedClaims = new Set(submissionRows.map((row) => row.claimId));
  const relevant = claims.filter(
    (claim) => touchedClaims.has(claim.id) || within(claim.joinedAt) || within(claim.updatedAt),
  );
  let approvedHours = 0,
    unverifiedHours = 0,
    approvedClaims = 0;
  for (const claim of relevant) {
    const approvedThisSemester =
      claim.status === 'approved' && claim.decision === 'approved' && within(claim.reviewedAt);
    if (approvedThisSemester) {
      approvedClaims++;
      approvedHours += Number(claim.hours || 0);
    }
    if (['active', 'submitted', 'revision'].includes(claim.status))
      unverifiedHours += Number(claim.hours || 0);
    taskFor(claim).claims.push({
      slot: claim.slot,
      status: statuses[claim.status],
      cancelledByTask: Boolean(claim.cancelled_by_task),
      cancelledByManager: Boolean(claim.cancelled_by_manager),
      slotDeleted: Boolean(claim.slotDeletedAt),
      joinedAt: claim.joinedAt,
      submittedAt: claim.submittedAt || null,
      reviewedAt: claim.reviewedAt || null,
      latestCumulativeHours: claim.hours || 0,
      approvedThisSemester,
      note: claim.note || '',
      link: claim.link || '',
    });
  }
  const authored = all(
    `SELECT id AS taskId,title,status AS taskStatus FROM tasks
    WHERE COALESCE(original_creator_id,created_by)=? AND created_at>=? AND created_at<? AND created_at<=?`,
    user.id,
    range.start,
    range.end,
    generatedAt,
  );
  for (const row of authored) taskFor(row).publishedByMe = true;
  const reviews = all(
    `SELECT t.id AS taskId,t.title,t.status AS taskStatus,r.decision,COUNT(*) AS count
    FROM reviews r JOIN submissions x ON x.id=r.submission_id JOIN claims c ON c.id=x.claim_id
    JOIN slots sl ON sl.id=c.slot_id JOIN tasks t ON t.id=sl.task_id
    WHERE r.user_id=? AND r.created_at>=? AND r.created_at<? AND r.created_at<=?
    GROUP BY t.id,r.decision`,
    user.id,
    range.start,
    range.end,
    generatedAt,
  );
  for (const row of reviews) taskFor(row).reviewsByMe += row.count;
  const activity = all(
    `SELECT e.task_id AS taskId,t.title,t.status AS taskStatus,e.action,COUNT(*) AS count,
    MIN(e.created_at) AS firstAt,MAX(e.created_at) AS lastAt FROM events e LEFT JOIN tasks t ON t.id=e.task_id
    WHERE e.user_id=? AND e.created_at>=? AND e.created_at<? AND e.created_at<=?
      AND (e.task_id IS NOT NULL OR e.action IN ('新增工作资料','修改工作资料','删除工作资料',
        '发起换届交接','接收换届交接','接收部长职务','取消换届交接','拒绝换届交接',
        '通过注册申请','退回注册申请','调整部门职务','删除成员账号','永久删除成员记录'))
    GROUP BY e.task_id,e.action ORDER BY MIN(e.created_at),e.task_id,e.action`,
    user.id,
    range.start,
    range.end,
    generatedAt,
  );
  const activityTotals = new Map();
  const materialActivity = all(
    `SELECT action,detail AS title,COUNT(*) AS count FROM events
    WHERE user_id=? AND created_at>=? AND created_at<? AND created_at<=?
      AND action IN ('新增工作资料','修改工作资料','删除工作资料') GROUP BY action,detail`,
    user.id,
    range.start,
    range.end,
    generatedAt,
  );
  for (const row of activity) {
    activityTotals.set(row.action, (activityTotals.get(row.action) || 0) + row.count);
    if (row.taskId)
      taskFor(row).activity.push({
        action: row.action,
        count: row.count,
        firstAt: row.firstAt,
        lastAt: row.lastAt,
      });
  }
  const carryOver = claims
    .filter(
      (claim) =>
        !touchedClaims.has(claim.id) &&
        !within(claim.joinedAt) &&
        !within(claim.updatedAt) &&
        ['active', 'submitted', 'revision'].includes(claim.status) &&
        claim.taskStatus !== 'withdrawn' &&
        !claim.slotDeletedAt,
    )
    .map((claim) => ({
      taskId: claim.taskId,
      title: claim.title,
      slot: claim.slot,
      status: statuses[claim.status],
    }));
  return {
    ...range,
    generatedAt,
    scope:
      '按本人认领、提交、收到审核、发布、审核及协作操作的实际记录时间归属学期，不按任务截止时间。状态以生成时记录为准。工时是岗位最新版本的累计值，可能含跨学期投入，不等于本学期新增工时。仅涵盖协作台留存的记录，不推断线下工作。',
    metrics: {
      tasks: tasks.size,
      claims: relevant.length,
      newClaims: relevant.filter((row) => within(row.joinedAt)).length,
      submissions: submissionRows.filter((row) => within(row.submittedAt)).length,
      approvedClaims,
      approvedCumulativeHours: round(approvedHours),
      unverifiedCumulativeHours: round(unverifiedHours),
      publishedTasks: authored.length,
      reviewsByMe: reviews.reduce((sum, row) => sum + row.count, 0),
      ongoingClaims: relevant.filter(
        (row) =>
          ['active', 'submitted', 'revision'].includes(row.status) &&
          row.taskStatus !== 'withdrawn' &&
          !row.slotDeletedAt,
      ).length,
    },
    activity: [...activityTotals].map(([action, count]) => ({ action, count })),
    tasks: [...tasks.values()],
    materialActivity,
    carryOver,
  };
}

export function semesterModelContext(report) {
  const { tasks, carryOver, materialActivity, ...overview } = report;
  const selected = [];
  let characters = 0;
  for (const task of tasks) {
    const compact = {
      ...task,
      claims: task.claims.map((claim) => ({
        ...claim,
        note: claim.note.slice(0, 400),
        link: claim.link.slice(0, 300),
      })),
    };
    const size = JSON.stringify(compact).length;
    if (characters + size > 24000) break;
    selected.push(compact);
    characters += size;
  }
  return {
    ...overview,
    tasks: selected,
    materialActivity: materialActivity
      .slice(0, 20)
      .map((item) => ({ ...item, title: item.title.slice(0, 200) })),
    carryOver: carryOver.slice(0, 20),
    coverage: {
      totalTasks: tasks.length,
      detailedTasks: selected.length,
      omittedTasks: tasks.length - selected.length,
      totalCarryOver: carryOver.length,
      shownCarryOver: Math.min(20, carryOver.length),
      totalMaterialRecords: materialActivity.length,
      shownMaterialRecords: Math.min(20, materialActivity.length),
      note: '统计覆盖全部记录；事项过多时仅发送部分明细，完整事项可下载本学期工作记录。提交说明仅为摘录，不代表读取了成果附件。',
    },
  };
}

export function semesterReportText(report) {
  return [
    `${report.label} · 我的工作记录`,
    `${report.from} 至 ${report.to}（不含结束日，北京时间）`,
    `生成于 ${report.generatedAt}`,
    report.scope,
    '',
    `参与或处理任务 ${report.metrics.tasks} 项；参与岗位 ${report.metrics.claims} 个；本期提交 ${report.metrics.submissions} 版；本期验收岗位 ${report.metrics.approvedClaims} 个。`,
    `本期验收岗位的累计工时 ${report.metrics.approvedCumulativeHours} 小时；未验收岗位最新申报累计工时 ${report.metrics.unverifiedCumulativeHours} 小时。`,
    `发布任务 ${report.metrics.publishedTasks} 项；本人审核 ${report.metrics.reviewsByMe} 次。`,
    '',
    ...report.activity.map((item) => `${item.action}：${item.count} 次`),
    ...report.materialActivity.map((item) => `${item.action} · ${item.title} · ${item.count} 次`),
    '',
    ...report.tasks.flatMap((task, index) => [
      `${index + 1}. ${task.title}（${task.taskStatus}）`,
      ...(task.publishedByMe ? ['本人发布'] : []),
      ...(task.reviewsByMe ? [`本人审核 ${task.reviewsByMe} 次`] : []),
      ...task.activity.map((item) => `${item.action}：${item.count} 次`),
      ...task.claims.map(
        (claim) =>
          `${claim.slot} · ${claim.status}${claim.slotDeleted ? ' · 岗位已删除' : ''} · 最新申报累计 ${claim.latestCumulativeHours} 小时\n${claim.note}${claim.link ? '\n' + claim.link : ''}`,
      ),
      '',
    ]),
    '跨学期在手事项（本期暂无操作记录，不计入上方参与统计）',
    ...report.carryOver.map((item) => `${item.title} · ${item.slot} · ${item.status}`),
  ].join('\n');
}
