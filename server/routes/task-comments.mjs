import { body } from '../http-body.mjs';
import { id, now, record, transaction } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { canManageTask } from '../permissions.mjs';
import { notify } from '../notifications.mjs';

const uuid = /^[a-f0-9-]{36}$/;

export function createTaskCommentRoutes({ db, get, run, domain }) {
  return async function taskComments({ req, path, method, user }) {
    const statusMatch = path.match(/^\/api\/task-comments\/([a-f0-9-]{36})\/status$/);
    if (statusMatch && method === 'PUT') {
      const comment = get(
        `SELECT tc.*,c.user_id AS submission_author FROM task_comments tc
        LEFT JOIN submissions x ON x.id=tc.submission_id
        LEFT JOIN claims c ON c.id=x.claim_id WHERE tc.id=?`,
        statusMatch[1],
      );
      if (!comment || comment.anchor_type === 'general') fail(404, '定位意见不存在');
      const input = await body(req, 512);
      return transaction(db, () => {
        const currentComment = get(
          `SELECT tc.*,c.user_id AS submission_author FROM task_comments tc
          LEFT JOIN submissions x ON x.id=tc.submission_id
          LEFT JOIN claims c ON c.id=x.claim_id WHERE tc.id=?`,
          comment.id,
        );
        if (!currentComment || currentComment.anchor_type === 'general')
          fail(404, '定位意见不存在');
        const task = domain.taskExists(currentComment.task_id);
        const actor = get('SELECT * FROM users WHERE id=?', user.id);
        if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
        const manager = canManageTask(actor, task);
        if (!manager && currentComment.submission_author !== actor.id)
          fail(403, '无权处理这条意见');
        const status =
          input.status ||
          (input.resolved === true
            ? manager
              ? 'confirmed'
              : 'revised'
            : input.resolved === false
              ? 'pending'
              : '');
        if (!['pending', 'revised', 'confirmed'].includes(status)) fail(400, '意见状态无效');
        if (status === 'revised' && currentComment.submission_author !== actor.id)
          fail(403, '仅成果作者可标记已修改');
        if (status !== 'revised' && !manager) fail(403, '仅任务负责人可确认或重新打开意见');
        run(
          'UPDATE task_comments SET resolution_status=?,resolved_at=?,resolved_by=? WHERE id=?',
          status,
          status === 'confirmed' ? now() : null,
          status === 'confirmed' ? actor.id : null,
          currentComment.id,
        );
        record(
          db,
          task.id,
          actor.id,
          { pending: '重新打开定位意见', revised: '标记定位意见已修改', confirmed: '确认定位意见' }[
            status
          ],
          currentComment.content.slice(0, 100),
        );
        return { ok: true, status };
      });
    }
    const match = path.match(/^\/api\/tasks\/([^/]+)\/comments$/);
    if (!match || method !== 'POST') return;
    const task = domain.taskExists(match[1]);
    const input = await body(req, 8192);
    const content = str(input.content, '留言', 1000);
    const submissionId = input.submissionId || null;
    if (submissionId && (typeof submissionId !== 'string' || !uuid.test(submissionId)))
      fail(400, '成果版本无效');
    const submission = submissionId
      ? get(
          `SELECT s.id,s.version,c.user_id AS author_id,r.decision
             FROM submissions s JOIN claims c ON c.id=s.claim_id JOIN slots sl ON sl.id=c.slot_id
             LEFT JOIN reviews r ON r.submission_id=s.id
             WHERE s.id=? AND sl.task_id=?`,
          submissionId,
          task.id,
        )
      : null;
    if (submissionId && !submission) fail(404, '成果版本不存在');
    const anchorType = input.anchorType || 'general';
    if (!['general', 'text', 'image', 'pdf'].includes(anchorType)) fail(400, '意见位置类型无效');
    if (anchorType !== 'general' && !submission) fail(400, '定位意见必须关联一版成果');
    const anchorText = anchorType === 'text' ? str(input.anchorText, '引用原文', 200) : '';
    let anchorAttachmentId = null;
    let anchorPage = null;
    let anchorX = null;
    let anchorY = null;
    if (anchorType === 'image' || anchorType === 'pdf') {
      anchorAttachmentId = input.anchorAttachmentId;
      if (typeof anchorAttachmentId !== 'string' || !uuid.test(anchorAttachmentId))
        fail(400, '请选择成果附件');
      const attachment = get(
        `SELECT a.mime FROM submission_attachments sa JOIN attachments a ON a.id=sa.attachment_id
        WHERE sa.submission_id=? AND sa.attachment_id=?`,
        submissionId,
        anchorAttachmentId,
      );
      if (
        !attachment ||
        (anchorType === 'image'
          ? !attachment.mime.startsWith('image/')
          : attachment.mime !== 'application/pdf')
      )
        fail(400, '所选附件不属于该成果或格式不符');
      if (anchorType === 'pdf') {
        anchorPage = Number(input.anchorPage);
        if (!Number.isInteger(anchorPage) || anchorPage < 1 || anchorPage > 2000)
          fail(400, 'PDF 页码无效');
      }
      anchorX = Number(input.anchorX);
      anchorY = Number(input.anchorY);
      if (
        input.anchorX === '' ||
        input.anchorY === '' ||
        !Number.isFinite(anchorX) ||
        !Number.isFinite(anchorY) ||
        anchorX < 0 ||
        anchorX > 100 ||
        anchorY < 0 ||
        anchorY > 100
      )
        fail(400, '请指定图片或页面上的百分比位置');
    }
    const recipientId = input.recipientId || null;
    if (recipientId && (typeof recipientId !== 'string' || recipientId.length > 100))
      fail(400, '提醒对象无效');
    return transaction(db, () => {
      const actor = get('SELECT * FROM users WHERE id=?', user.id);
      if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
      const currentTask = domain.taskExists(task.id);
      if (
        submission &&
        !canManageTask(actor, currentTask) &&
        submission.author_id !== actor.id &&
        submission.decision !== 'approved'
      )
        fail(403, '无权讨论这份成果');
      if (recipientId) {
        const involved =
          recipientId === currentTask.created_by ||
          Boolean(
            get(
              'SELECT 1 FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND c.user_id=? LIMIT 1',
              currentTask.id,
              recipientId,
            ),
          );
        const recipient = get('SELECT id,status,access_role FROM users WHERE id=?', recipientId);
        if (!involved || !recipient || recipient.status !== 'approved')
          fail(400, '提醒对象不在此任务中');
        if (
          submission &&
          !canManageTask({ id: recipientId, access_role: recipient.access_role }, currentTask) &&
          submission.author_id !== recipientId &&
          submission.decision !== 'approved'
        )
          fail(400, '提醒对象无权查看这份成果');
      }
      const commentId = id();
      run(
        `INSERT INTO task_comments (id,task_id,submission_id,user_id,content,created_at,
         anchor_type,anchor_text,anchor_attachment_id,anchor_page,anchor_x,anchor_y)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        commentId,
        currentTask.id,
        submissionId,
        actor.id,
        content,
        now(),
        anchorType,
        anchorText,
        anchorAttachmentId,
        anchorPage,
        anchorX,
        anchorY,
      );
      if (recipientId && recipientId !== actor.id)
        notify(run, {
          userId: recipientId,
          taskId: currentTask.id,
          submissionId,
          type: 'task-comment',
          title: '有新的任务留言',
          content: `《${currentTask.title}》：${actor.nickname || actor.name} 提醒你查看留言。`,
          dedupeKey: `task-comment:${commentId}:${recipientId}`,
        });
      return { id: commentId };
    });
  };
}
