import { fail } from '../validation.mjs';
import { xlsxWorkbook } from '../xlsx.mjs';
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
