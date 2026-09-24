const MAX_HISTORY_ITEMS = 40;
const MAX_RESULT_ITEMS = 20;

const claimStatuses = Object.freeze({
  active: '进行中',
  submitted: '待审核',
  revision: '退回修改',
  approved: '已验收',
  withdrawn: '已退出或撤回',
});

function historyPeriod(question) {
  const text = String(question || '');
  const today = new Date(Date.now() + 8 * 3600000);
  const currentYear = today.getUTCFullYear();
  const currentMonth = today.getUTCMonth() + 1;
  const explicit = text.match(/\b(20\d{2})年(?:(1[0-2]|0?[1-9])月)?/);
  let year;
  let month;
  if (explicit) {
    year = Number(explicit[1]);
    month = explicit[2] ? Number(explicit[2]) : null;
  } else if (/去年/.test(text)) year = currentYear - 1;
  else if (/今年/.test(text)) year = currentYear;
  else if (/上个?月/.test(text)) {
    year = currentMonth === 1 ? currentYear - 1 : currentYear;
    month = currentMonth === 1 ? 12 : currentMonth - 1;
  } else if (/本月|这个月/.test(text)) {
    year = currentYear;
    month = currentMonth;
  } else return null;
  const start = new Date(Date.UTC(year, month ? month - 1 : 0, 1) - 8 * 3600000);
  const end = new Date(
    Date.UTC(month ? (month === 12 ? year + 1 : year) : year + 1, month ? month % 12 : 0, 1) -
      8 * 3600000,
  );
  return {
    label: month ? `${year}年${month}月` : `${year}年`,
    start: start.toISOString(),
    end: end.toISOString(),
  };
}

export function myTaskHistory({ all }, user, question = '') {
  const period = historyPeriod(question);
  const rows = all(
    `SELECT t.id AS taskId,t.title,t.status AS taskStatus,sl.name AS slot,
      sl.hours AS plannedHours,c.status,c.created_at AS joinedAt,c.updated_at AS statusAt,
      c.cancelled_by_task AS cancelledByTask,c.cancelled_by_manager AS cancelledByManager,
      latest.version,latest.hours AS actualHours,latest.created_at AS submittedAt,
      r.decision AS reviewDecision,r.created_at AS reviewedAt
     FROM claims c JOIN slots sl ON sl.id=c.slot_id JOIN tasks t ON t.id=sl.task_id
     LEFT JOIN submissions latest ON latest.id=(
       SELECT x.id FROM submissions x WHERE x.claim_id=c.id ORDER BY x.version DESC LIMIT 1)
     LEFT JOIN reviews r ON r.submission_id=latest.id
     WHERE c.user_id=? ORDER BY c.created_at DESC,c.rowid DESC`,
    user.id,
  )
    .filter(
      (row) =>
        !period ||
        [row.joinedAt, row.submittedAt, row.reviewedAt].some(
          (date) => date && date >= period.start && date < period.end,
        ),
    )
    .sort((left, right) =>
      String(
        right.reviewedAt || right.submittedAt || right.statusAt || right.joinedAt,
      ).localeCompare(
        String(left.reviewedAt || left.submittedAt || left.statusAt || left.joinedAt),
      ),
    );
  const approved = rows.filter(
    (row) =>
      row.status === 'approved' &&
      row.reviewDecision === 'approved' &&
      (!period || (row.reviewedAt >= period.start && row.reviewedAt < period.end)),
  );
  return {
    period: period?.label || '全部历史',
    totalClaims: rows.length,
    approvedClaims: approved.length,
    approvedHours:
      Math.round(approved.reduce((total, row) => total + Number(row.actualHours || 0), 0) * 100) /
      100,
    shown: Math.min(rows.length, MAX_HISTORY_ITEMS),
    hasMore: rows.length > MAX_HISTORY_ITEMS,
    records: rows.slice(0, MAX_HISTORY_ITEMS).map((row) => ({
      taskId: row.taskId,
      task: row.title,
      slot: row.slot,
      status:
        row.status === 'withdrawn'
          ? row.cancelledByTask
            ? '任务撤回'
            : row.cancelledByManager
              ? '负责人取消认领'
              : '已退出岗位'
          : claimStatuses[row.status] || row.status,
      taskStatus: row.taskStatus === 'withdrawn' ? '任务已撤回' : '任务未撤回',
      joinedAt: row.joinedAt,
      submittedAt: row.submittedAt || null,
      approvedAt: row.reviewDecision === 'approved' ? row.reviewedAt : null,
      plannedHours: row.plannedHours,
      actualHours: row.actualHours,
      actualHoursVerified: row.status === 'approved' && row.reviewDecision === 'approved',
    })),
  };
}

function resolveMember({ all }, user, question, explicitName) {
  if (!explicitName && /(?:我上传|我提交|我的成果|我的作品)/.test(question))
    return { status: 'found', member: user };
  const people = all(
    "SELECT id,name,nickname,student_id AS studentId FROM users WHERE status='approved'",
  );
  const wanted = String(explicitName || question || '').trim();
  const candidates = people
    .map((person) => {
      const names = [person.name, person.nickname, person.studentId].filter(
        (name) => typeof name === 'string' && name.trim().length >= 2,
      );
      const matched = names.filter((name) =>
        explicitName ? wanted === name : wanted.includes(name),
      );
      const bestName = matched.sort((left, right) => right.length - left.length)[0] || '';
      return { person, matchedName: bestName, score: bestName.length };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score);
  if (!candidates.length) return { status: 'name_needed' };
  if (
    candidates
      .slice(1)
      .some(
        (candidate) =>
          candidate.score === candidates[0].score ||
          !candidates[0].matchedName.includes(candidate.matchedName),
      )
  )
    return { status: 'ambiguous' };
  return { status: 'found', member: candidates[0].person };
}

export function memberSubmissionHistory(database, user, question, explicitName = '') {
  const resolved = resolveMember(database, user, question, explicitName);
  if (resolved.status !== 'found') return { status: resolved.status, records: [] };
  const member = resolved.member;
  const visibility = `(
    r.decision='approved' OR c.user_id=? OR ?=1 OR (?=1 AND t.created_by=?))`;
  const visibilityArgs = [
    user.id,
    user.access_role === 'minister' ? 1 : 0,
    user.access_role === 'vice_minister' ? 1 : 0,
    user.id,
  ];
  const from = `FROM submissions sub JOIN claims c ON c.id=sub.claim_id
    JOIN slots sl ON sl.id=c.slot_id JOIN tasks t ON t.id=sl.task_id
    LEFT JOIN reviews r ON r.submission_id=sub.id
    WHERE c.user_id=? AND ${visibility}`;
  const totalVisible = database.get(`SELECT COUNT(*) AS n ${from}`, member.id, ...visibilityArgs).n;
  const records = database.all(
    `SELECT sub.id,t.id AS taskId,t.title AS task,sl.name AS slot,
      sub.version,sub.note,sub.link,sub.hours,sub.created_at AS submittedAt,
      r.decision,r.created_at AS reviewedAt ${from}
     ORDER BY sub.created_at DESC,sub.rowid DESC LIMIT ?`,
    member.id,
    ...visibilityArgs,
    MAX_RESULT_ITEMS,
  );
  const fileRows = records.length
    ? database.all(
        `SELECT sa.submission_id AS submissionId,a.original_name AS name
         FROM submission_attachments sa JOIN attachments a ON a.id=sa.attachment_id
         WHERE sa.submission_id IN (${records.map(() => '?').join(',')})
         ORDER BY sa.submission_id,sa.position`,
        ...records.map((record) => record.id),
      )
    : [];
  return {
    status: 'found',
    member: member.nickname || member.name,
    totalVisible,
    shown: records.length,
    hasMore: totalVisible > records.length,
    records: records.map((record) => ({
      taskId: record.taskId,
      task: record.task,
      slot: record.slot,
      version: record.version,
      note: record.note.slice(0, 1200),
      link: record.link.slice(0, 500),
      hours: record.hours,
      submittedAt: record.submittedAt,
      reviewStatus:
        record.decision === 'approved'
          ? '已验收'
          : record.decision === 'revision'
            ? '退回修改'
            : '待审核',
      reviewedAt: record.reviewedAt,
      attachments: fileRows
        .filter((file) => file.submissionId === record.id)
        .map((file) => file.name),
    })),
  };
}
