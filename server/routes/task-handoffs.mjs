import { body } from '../http-body.mjs';
import { id, now, record, transaction } from '../store.mjs';
import { notify } from '../notifications.mjs';
import { canManageTask, requireMinister, requireTaskOwnerOrMinister } from '../permissions.mjs';
import { fail, str } from '../validation.mjs';

export function createTaskHandoffRoutes({ db, get, all, run, domain }) {
  return async function handoffs({ req, path, method, user }) {
    if (path === '/api/task-managers' && method === 'GET') {
      requireMinister(user);
      return all(
        "SELECT id,name,nickname,access_role FROM users WHERE status='approved' AND access_role IN ('minister','vice_minister') ORDER BY access_role,name",
      );
    }
    const transferMatch = path.match(/^\/api\/tasks\/([a-f0-9-]{36})\/handover$/);
    if (transferMatch && method === 'POST') {
      requireMinister(user);
      const task = domain.taskExists(transferMatch[1]);
      domain.requireMutable(task);
      const input = await body(req, 2048);
      return transaction(db, () => {
        // Body parsing yields to other requests; authorize against the rows we write.
        const task = domain.taskExists(transferMatch[1]);
        domain.requireMutable(task);
        const actor = get('SELECT * FROM users WHERE id=?', user.id);
        if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
        requireMinister(actor);
        const target = get(
          "SELECT id,name,nickname FROM users WHERE id=? AND status='approved' AND access_role IN ('minister','vice_minister')",
          input.userId,
        );
        if (!target) fail(400, '新负责人必须是已审核的部长或副部长');
        if (target.id === task.created_by) fail(400, '新负责人不能与当前负责人相同');
        run(
          `UPDATE tasks SET original_creator_id=COALESCE(original_creator_id,created_by),
           original_creator_name=CASE WHEN original_creator_name='' THEN
            COALESCE((SELECT COALESCE(NULLIF(u.nickname,''),u.name) FROM users u WHERE u.id=tasks.created_by),'')
           ELSE original_creator_name END WHERE id=?`,
          task.id,
        );
        run('UPDATE tasks SET created_by=?,revision=revision+1 WHERE id=?', target.id, task.id);
        record(
          db,
          task.id,
          actor.id,
          '交接任务负责人',
          `${task.title} → ${target.nickname || target.name}`,
        );
        const recipients = new Set([task.created_by, target.id]);
        for (const claim of all(
          "SELECT DISTINCT c.user_id FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND c.status IN ('active','revision','submitted')",
          task.id,
        ))
          recipients.add(claim.user_id);
        for (const recipient of recipients)
          if (recipient !== actor.id)
            notify(run, {
              userId: recipient,
              taskId: task.id,
              type: 'task-handover',
              title: '任务负责人已交接',
              content: `《${task.title}》现由 ${target.nickname || target.name} 负责。`,
              dedupeKey: `task-handover:${task.id}:${id()}:${recipient}`,
            });
        return { ok: true, ownerId: target.id };
      });
    }
    const dependencyMatch = path.match(/^\/api\/slots\/([a-f0-9-]{36})\/dependency$/);
    if (dependencyMatch && method === 'PUT') {
      const target = get(
        'SELECT * FROM slots WHERE id=? AND deleted_at IS NULL',
        dependencyMatch[1],
      );
      if (!target) fail(404, '岗位不存在');
      const input = await body(req, 2048);
      return transaction(db, () => {
        const target = get(
          'SELECT * FROM slots WHERE id=? AND deleted_at IS NULL',
          dependencyMatch[1],
        );
        if (!target) fail(404, '岗位不存在');
        const task = domain.taskExists(target.task_id);
        const actor = get('SELECT * FROM users WHERE id=?', user.id);
        if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
        requireTaskOwnerOrMinister(task, actor);
        domain.requireMutable(task);
        const sourceId = input.dependsOnSlotId || null;
        if (sourceId) {
          const source = get(
            'SELECT id,task_id FROM slots WHERE id=? AND deleted_at IS NULL',
            sourceId,
          );
          if (!source || source.task_id !== target.task_id || source.id === target.id)
            fail(400, '前置岗位必须是同一任务中的其他岗位');
          // Walk the dependency chain. The visited set stops the walk if the stored
          // rows already contain a cycle that does not include the target — a bare
          // `while (cursor)` would spin forever and hang the event loop.
          const visited = new Set();
          let cursor = source.id;
          while (cursor) {
            if (cursor === target.id) fail(400, '岗位交接不能形成循环');
            if (visited.has(cursor)) fail(409, '岗位交接数据存在循环，请联系部长检查');
            visited.add(cursor);
            cursor = get(
              'SELECT depends_on_slot_id FROM slots WHERE id=?',
              cursor,
            )?.depends_on_slot_id;
          }
        }
        run('UPDATE slots SET depends_on_slot_id=? WHERE id=?', sourceId, target.id);
        record(
          db,
          task.id,
          actor.id,
          '调整岗位交接',
          `${target.name}：${sourceId ? '设置前置岗位' : '取消前置岗位'}`,
        );
        return { ok: true };
      });
    }
    const blockerMatch = path.match(/^\/api\/claims\/([a-f0-9-]{36})\/blocker$/);
    if (blockerMatch && method === 'PUT') {
      const claim = get(
        'SELECT c.*,s.task_id,s.name AS slot_name FROM claims c JOIN slots s ON s.id=c.slot_id WHERE c.id=?',
        blockerMatch[1],
      );
      if (!claim) fail(404, '认领不存在');
      if (!['active', 'revision'].includes(claim.status)) fail(409, '当前岗位不能报告阻塞');
      const input = await body(req, 2048);
      const reason = str(input.reason, '受阻原因', 500, true);
      return transaction(db, () => {
        const current = get('SELECT * FROM claims WHERE id=?', claim.id);
        const currentTask = domain.taskExists(claim.task_id);
        const actor = get('SELECT * FROM users WHERE id=?', user.id);
        if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
        domain.requireActive(currentTask);
        if (!current || !['active', 'revision'].includes(current.status))
          fail(409, '当前岗位不能报告阻塞');
        if (current.user_id !== actor.id && !canManageTask(actor, currentTask))
          fail(403, '无权调整阻塞状态');
        run(
          'UPDATE claims SET blocker_reason=?,blocker_since=? WHERE id=?',
          reason,
          reason ? current.blocker_since || now() : null,
          claim.id,
        );
        record(
          db,
          currentTask.id,
          actor.id,
          reason ? '报告岗位受阻' : '解除岗位受阻',
          `${claim.slot_name}${reason ? '：' + reason : ''}`,
        );
        if (reason && currentTask.created_by !== actor.id)
          notify(run, {
            userId: currentTask.created_by,
            taskId: currentTask.id,
            claimId: claim.id,
            type: 'task-blocked',
            title: '岗位需要协助',
            content: `《${currentTask.title}》的「${claim.slot_name}」受阻：${reason}`,
            dedupeKey: `task-blocked:${claim.id}:${id()}`,
          });
        return { ok: true };
      });
    }
  };
}
