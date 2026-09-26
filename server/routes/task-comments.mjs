import { body } from '../http-body.mjs';
import { id, now, transaction } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { canManageTask } from '../permissions.mjs';
import { notify } from '../notifications.mjs';

const uuid = /^[a-f0-9-]{36}$/;

export function createTaskCommentRoutes({ db, get, run, domain }) {
  return async function taskComments({ req, path, method, user }) {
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
    if (
      submission &&
      !canManageTask(user, task) &&
      submission.author_id !== user.id &&
      submission.decision !== 'approved'
    )
      fail(403, '无权讨论这份成果');
    const recipientId = input.recipientId || null;
    if (recipientId) {
      if (typeof recipientId !== 'string' || recipientId.length > 100) fail(400, '提醒对象无效');
      const involved =
        recipientId === task.created_by ||
        Boolean(
          get(
            'SELECT 1 FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND c.user_id=? LIMIT 1',
            task.id,
            recipientId,
          ),
        );
      const recipient = get('SELECT id,status,access_role FROM users WHERE id=?', recipientId);
      if (!involved || !recipient || recipient.status !== 'approved')
        fail(400, '提醒对象不在此任务中');
      if (
        submission &&
        !canManageTask({ id: recipientId, access_role: recipient.access_role }, task) &&
        submission.author_id !== recipientId &&
        submission.decision !== 'approved'
      )
        fail(400, '提醒对象无权查看这份成果');
    }
    return transaction(db, () => {
      const commentId = id();
      run(
        'INSERT INTO task_comments (id,task_id,submission_id,user_id,content,created_at) VALUES (?,?,?,?,?,?)',
        commentId,
        task.id,
        submissionId,
        user.id,
        content,
        now(),
      );
      if (recipientId && recipientId !== user.id)
        notify(run, {
          userId: recipientId,
          taskId: task.id,
          submissionId,
          type: 'task-comment',
          title: '有新的任务留言',
          content: `《${task.title}》：${user.nickname || user.name} 提醒你查看留言。`,
          dedupeKey: `task-comment:${commentId}:${recipientId}`,
        });
      return { id: commentId };
    });
  };
}
