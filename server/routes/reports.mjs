import { fail } from '../validation.mjs';
import { xlsxWorkbook } from '../xlsx.mjs';
import { semesterRange } from '../../web/semester.js';
import { mySemesterReport, semesterReportText } from '../assistant-semester.mjs';
const labelsForExport = (value, cancelledByTask = false, cancelledByManager = false) =>
  cancelledByTask
    ? '任务撤回'
    : cancelledByManager
      ? '部长取消'
      : {
          active: '进行中',
          submitted: '待审核',
          revision: '需修改',
          approved: '已完成',
          withdrawn: '已退出',
        }[value] ||
        value ||
        '';
export function exportRange(searchParams) {
  const from = searchParams.get('from') || '',
    to = searchParams.get('to') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to))
    fail(400, '请提供 from 和 to，格式为 YYYY-MM-DD');
  for (const value of [from, to]) {
    const [year, month, day] = value.split('-').map(Number),
      check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    )
      fail(400, '日期区间不正确');
  }
  const start = new Date(`${from}T00:00:00+08:00`),
    end = new Date(`${to}T00:00:00+08:00`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start)
    fail(400, '日期区间不正确');
  end.setUTCDate(end.getUTCDate() + 1);
  if (end - start > 366 * 24 * 60 * 60 * 1000) fail(400, '一次最多导出 366 天');
  return { from, to, start: start.toISOString(), end: end.toISOString() };
}
function exportFilename(from, to) {
  return `publicity-work-records-${from}-${to}.xlsx`;
}

export function createReportRoutes({ all, requireMinister }) {
  return async function reports({ path, method, requestUrl, user }) {
    if (path === '/api/reports/my-semester' && method === 'GET') {
      const semester = requestUrl.searchParams.get('semester') || undefined;
      if (semester && !/^20\d{2}-(spring|autumn)$/.test(semester)) fail(400, '学期格式无效');
      const report = mySemesterReport({ all }, user, { semester });
      return {
        __binary: Buffer.from(semesterReportText(report)),
        mime: 'text/plain; charset=utf-8',
        filename: `my-work-${report.semester}.txt`,
      };
    }
    if (path === '/api/reports/semester' && method === 'GET') {
      requireMinister(user);
      const semester = requestUrl.searchParams.get('semester') || '';
      if (!/^20\d{2}-(spring|autumn)$/.test(semester)) fail(400, '学期格式无效');
      const { from, to, start: startAt, end: endAt } = semesterRange(semester);
      const tasks = all(
        `SELECT t.id,t.title,t.deadline,t.status,t.original_creator_name,
         COALESCE(NULLIF(u.nickname,''),u.name) AS ownerName,
         (SELECT MAX(r.created_at) FROM reviews r JOIN submissions x ON x.id=r.submission_id
          JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id
          WHERE s.task_id=t.id AND r.decision='approved') AS completedAt,
         (SELECT COUNT(*) FROM reviews r JOIN submissions x ON x.id=r.submission_id
          JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id
          WHERE s.task_id=t.id AND r.decision='revision') AS revisionCount,
         (SELECT COUNT(*) FROM claims c JOIN slots s ON s.id=c.slot_id
          WHERE s.task_id=t.id AND c.status='submitted') AS pendingReviews,
         (SELECT COUNT(*) FROM claims c JOIN slots s ON s.id=c.slot_id
          WHERE s.task_id=t.id AND c.blocker_reason!='' AND c.status IN ('active','revision')) AS blockers
         FROM tasks t JOIN users u ON u.id=t.created_by
         WHERE t.deadline>=? AND t.deadline<? ORDER BY t.deadline,t.id`,
        startAt,
        endAt,
      );
      const slotRows = all(
        `SELECT s.task_id AS taskId,s.capacity,
         SUM(CASE WHEN c.status='approved' THEN 1 ELSE 0 END) AS approved
         FROM slots s LEFT JOIN claims c ON c.slot_id=s.id
         WHERE s.deleted_at IS NULL AND s.task_id IN
          (SELECT id FROM tasks WHERE deadline>=? AND deadline<?)
         GROUP BY s.id`,
        startAt,
        endAt,
      );
      const byTask = new Map();
      for (const slot of slotRows) {
        const progress = byTask.get(slot.taskId) || { capacity: 0, approved: 0, ready: true };
        progress.capacity += slot.capacity;
        progress.approved += slot.approved || 0;
        progress.ready &&= (slot.approved || 0) >= slot.capacity;
        byTask.set(slot.taskId, progress);
      }
      const items = tasks.map((task) => {
        const progress = byTask.get(task.id) || { capacity: 0, approved: 0, ready: false };
        const complete = task.status === 'active' && progress.capacity > 0 && progress.ready;
        const late =
          task.status === 'active' &&
          (complete
            ? Date.parse(task.completedAt || '') > Date.parse(task.deadline)
            : Date.now() > Date.parse(task.deadline));
        return { ...task, ...progress, complete, late };
      });
      const featured = all(
        `SELECT x.id AS submissionId,t.id AS taskId,t.title AS taskTitle,
         COALESCE(NULLIF(u.nickname,''),u.name) AS author,p.url AS publishedUrl
         FROM published_works p JOIN submissions x ON x.id=p.submission_id
         JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id
         JOIN tasks t ON t.id=s.task_id JOIN users u ON u.id=c.user_id
         JOIN reviews r ON r.submission_id=x.id AND r.decision='approved'
         WHERE p.featured=1 AND r.created_at>=? AND r.created_at<?
         ORDER BY r.created_at DESC,x.id DESC`,
        startAt,
        endAt,
      );
      return {
        semester,
        from,
        to,
        generatedAt: new Date().toISOString(),
        metrics: {
          tasks: items.length,
          completed: items.filter((item) => item.complete).length,
          overdue: items.filter((item) => item.late).length,
          revisions: items.reduce((total, item) => total + item.revisionCount, 0),
          open: items.filter((item) => item.status === 'active' && !item.complete).length,
        },
        tasks: items,
        featured,
      };
    }
    if (path === '/api/exports/work-records' && method === 'GET') {
      requireMinister(user);
      const range = exportRange(requestUrl.searchParams);
      const events = all(
        `SELECT e.created_at,e.action,e.detail,COALESCE(t.title,'') AS task_title,u.name,u.position FROM events e JOIN users u ON u.id=e.user_id LEFT JOIN tasks t ON t.id=e.task_id WHERE e.created_at>=? AND e.created_at<? ORDER BY e.created_at,e.id`,
        range.start,
        range.end,
      );
      const submissions = all(
        `SELECT s.id,s.created_at,s.version,s.note,s.link,s.hours,c.status,c.cancelled_by_task,c.cancelled_by_manager,sl.name AS slot_name,t.title AS task_title,u.name,r.decision,r.note AS review_note,r.created_at AS reviewed_at,reviewer.name AS reviewer_name,reviewer.nickname AS reviewer_nickname,reviewer.position AS reviewer_position FROM submissions s JOIN claims c ON c.id=s.claim_id JOIN slots sl ON sl.id=c.slot_id JOIN tasks t ON t.id=sl.task_id JOIN users u ON u.id=c.user_id LEFT JOIN reviews r ON r.submission_id=s.id LEFT JOIN users reviewer ON reviewer.id=r.user_id WHERE s.created_at>=? AND s.created_at<? ORDER BY s.created_at,s.id`,
        range.start,
        range.end,
      ).map((submission) => ({
        ...submission,
        attachments: all(
          'SELECT original_name FROM submission_attachments sa JOIN attachments a ON a.id=sa.attachment_id WHERE sa.submission_id=? ORDER BY sa.position',
          submission.id,
        )
          .map((a) => a.original_name)
          .join('；'),
      }));
      const eventRows = [
        ['时间（北京时间）', '成员', '角色', '任务', '动作', '详情'],
        ...events.map((event) => [
          new Date(event.created_at).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            hour12: false,
          }),
          event.name,
          event.position,
          event.task_title,
          event.action,
          event.detail,
        ]),
      ];
      const submissionRows = [
        [
          '提交时间（北京时间）',
          '成员',
          '任务',
          '岗位',
          '版本',
          '状态',
          '实际工时',
          '文字说明',
          '作品链接',
          '附件',
          '审核结果',
          '审核人员',
          '审核意见',
          '审核时间',
        ],
        ...submissions.map((submission) => [
          new Date(submission.created_at).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            hour12: false,
          }),
          submission.name,
          submission.task_title,
          submission.slot_name,
          submission.version,
          labelsForExport(
            submission.status,
            submission.cancelled_by_task,
            submission.cancelled_by_manager,
          ),
          submission.hours,
          submission.note,
          submission.link,
          submission.attachments,
          submission.decision ? labelsForExport(submission.decision) : '待审核',
          submission.reviewer_name
            ? `${submission.reviewer_nickname || submission.reviewer_name} · ${submission.reviewer_position || '干事'}`
            : '',
          submission.review_note || '',
          submission.reviewed_at
            ? new Date(submission.reviewed_at).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
                hour12: false,
              })
            : '',
        ]),
      ];
      return {
        __binary: xlsxWorkbook([eventRows, submissionRows]),
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: exportFilename(range.from, range.to),
      };
    }
  };
}
