import { body } from '../http-body.mjs';
import { id, now, record, transaction } from '../store.mjs';
import { requireMinister } from '../permissions.mjs';
import { notify } from '../notifications.mjs';
import { fail } from '../validation.mjs';

const uuid = /^[a-f0-9-]{36}$/;

export function createSuccessionRoutes({ db, get, all, run }) {
  function activeTasks(sourceId) {
    return all(
      `SELECT t.id,t.title,t.revision,t.deadline,
      (SELECT COUNT(*) FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=t.id AND c.status='submitted') AS pendingReviews,
      (SELECT COUNT(*) FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=t.id AND c.status IN ('active','revision')) AS activeClaims
      FROM tasks t WHERE t.created_by=? AND t.status='active' ORDER BY t.deadline,t.id`,
      sourceId,
    );
  }
  function proposalView(row) {
    return {
      ...row,
      tasks: JSON.parse(row.tasks_json),
      tasks_json: undefined,
      transferRole: Boolean(row.transfer_role),
    };
  }
  return async function succession({ req, path, method, user }) {
    if (path === '/api/handover/preview' && method === 'GET') {
      requireMinister(user);
      return {
        tasks: activeTasks(user.id),
        targets: all(
          "SELECT id,name,nickname,access_role AS accessRole FROM users WHERE id!=? AND status='approved' AND access_role IN ('minister','vice_minister') ORDER BY access_role,name",
          user.id,
        ),
        materials: get('SELECT COUNT(*) AS n FROM work_materials WHERE created_by=?', user.id).n,
        materialItems: all(
          'SELECT id,title,category,updated_at AS updatedAt FROM work_materials WHERE created_by=? ORDER BY updated_at DESC,id LIMIT 50',
          user.id,
        ),
      };
    }
    if (path === '/api/handover/inbox' && method === 'GET') {
      return all(
        `SELECT h.*,u.name AS sourceName,u.nickname AS sourceNickname FROM handover_proposals h
        JOIN users u ON u.id=h.source_id WHERE h.target_id=? AND h.status='pending'
        ORDER BY h.created_at DESC LIMIT 50`,
        user.id,
      ).map(proposalView);
    }
    if (path === '/api/handover/outbox' && method === 'GET') {
      requireMinister(user);
      return all(
        `SELECT h.*,u.name AS targetName,u.nickname AS targetNickname FROM handover_proposals h
        JOIN users u ON u.id=h.target_id WHERE h.source_id=? ORDER BY h.created_at DESC LIMIT 50`,
        user.id,
      ).map(proposalView);
    }
    if (path === '/api/handover/proposals' && method === 'POST') {
      requireMinister(user);
      const input = await body(req, 32768);
      if (
        typeof input.targetId !== 'string' ||
        input.targetId.length > 100 ||
        !Array.isArray(input.taskIds) ||
        input.taskIds.length > 500 ||
        typeof input.transferRole !== 'boolean'
      )
        fail(400, '交接清单无效');
      const selected = new Set(input.taskIds);
      if (
        selected.size !== input.taskIds.length ||
        [...selected].some((taskId) => !uuid.test(taskId))
      )
        fail(400, '交接任务无效');
      const target = get(
        "SELECT id,name,nickname,access_role FROM users WHERE id=? AND status='approved'",
        input.targetId,
      );
      if (
        !target ||
        target.id === user.id ||
        !['minister', 'vice_minister'].includes(target.access_role)
      )
        fail(400, '接收人须为已审核的部长或副部长');
      if (input.transferRole && target.access_role !== 'vice_minister')
        fail(400, '部长职务只能交接给副部长');
      const available = activeTasks(user.id);
      const tasks = available
        .filter((task) => selected.has(task.id))
        .map(({ id: taskId, revision, title }) => ({ id: taskId, revision, title }));
      if (tasks.length !== selected.size || (!tasks.length && !input.transferRole))
        fail(409, '交接清单中有已变更的任务');
      if (input.transferRole && tasks.length !== available.length)
        fail(409, '换届须包含当前负责的全部进行中任务');
      return transaction(db, () => {
        const proposalId = id();
        run(
          'INSERT INTO handover_proposals (id,source_id,target_id,tasks_json,transfer_role,status,created_at) VALUES (?,?,?,?,?,?,?)',
          proposalId,
          user.id,
          target.id,
          JSON.stringify(tasks),
          Number(input.transferRole),
          'pending',
          now(),
        );
        notify(run, {
          userId: target.id,
          type: 'handover-proposed',
          title: '有新的交接清单待确认',
          content: `${user.nickname || user.name}邀请你接收 ${tasks.length} 项任务${input.transferRole ? '及部长职务' : ''}。请到个人信息查看。`,
          dedupeKey: `handover-proposed:${proposalId}`,
        });
        record(
          db,
          null,
          user.id,
          '发起换届交接',
          `接收人：${target.nickname || target.name} · ${tasks.length} 项任务${input.transferRole ? '及部长职务' : ''}`,
        );
        return { id: proposalId, taskCount: tasks.length };
      });
    }
    const match = path.match(
      /^\/api\/handover\/proposals\/([a-f0-9-]{36})\/(accept|reject|cancel)$/,
    );
    if (!match || method !== 'POST') return;
    const proposal = get('SELECT * FROM handover_proposals WHERE id=?', match[1]);
    if (!proposal || proposal.status !== 'pending') fail(409, '交接清单已失效或已处理');
    const action = match[2];
    if (action === 'cancel' ? user.id !== proposal.source_id : user.id !== proposal.target_id)
      fail(403, '无权处理这份交接清单');
    if (action !== 'accept') {
      return transaction(db, () => {
        run(
          'UPDATE handover_proposals SET status=?,responded_at=? WHERE id=?',
          action === 'cancel' ? 'cancelled' : 'rejected',
          now(),
          proposal.id,
        );
        if (action === 'reject')
          notify(run, {
            userId: proposal.source_id,
            type: 'handover-rejected',
            title: '交接邀请已被拒绝',
            content: '接收人未接受交接，请重新安排。',
            dedupeKey: `handover-rejected:${proposal.id}`,
          });
        record(
          db,
          null,
          user.id,
          action === 'cancel' ? '取消换届交接' : '拒绝换届交接',
          `交接编号：${proposal.id}`,
        );
        return { ok: true };
      });
    }
    const source = get("SELECT * FROM users WHERE id=? AND status='approved'", proposal.source_id);
    const target = get("SELECT * FROM users WHERE id=? AND status='approved'", proposal.target_id);
    if (
      !source ||
      source.access_role !== 'minister' ||
      !target ||
      !['minister', 'vice_minister'].includes(target.access_role)
    )
      fail(409, '交接双方的职务或账号状态已变化');
    if (proposal.transfer_role && target.access_role !== 'vice_minister')
      fail(409, '接收人的职务已变化');
    const tasks = JSON.parse(proposal.tasks_json);
    const current = activeTasks(source.id);
    if (proposal.transfer_role && current.length !== tasks.length)
      fail(409, '负责人新增或撤回了任务，请重新发起交接');
    for (const task of tasks) {
      const latest = current.find((item) => item.id === task.id);
      if (!latest || latest.revision !== task.revision)
        fail(409, `《${task.title}》已变化，请重新发起交接`);
    }
    return transaction(db, () => {
      for (const task of tasks) {
        run(
          `UPDATE tasks SET created_by=?,revision=revision+1,
          original_creator_id=COALESCE(original_creator_id,?),
          original_creator_name=CASE WHEN original_creator_name='' THEN ? ELSE original_creator_name END
          WHERE id=? AND created_by=?`,
          target.id,
          source.id,
          source.nickname || source.name,
          task.id,
          source.id,
        );
        record(
          db,
          task.id,
          user.id,
          '接收换届交接',
          `${source.nickname || source.name} → ${target.nickname || target.name}`,
        );
        const recipients = all(
          `SELECT DISTINCT c.user_id FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND c.status IN ('active','revision','submitted')`,
          task.id,
        );
        for (const recipient of recipients)
          if (recipient.user_id !== target.id)
            notify(run, {
              userId: recipient.user_id,
              taskId: task.id,
              type: 'task-handover',
              title: '任务负责人已交接',
              content: `《${task.title}》现由 ${target.nickname || target.name} 负责。`,
              dedupeKey: `handover:${proposal.id}:${task.id}:${recipient.user_id}`,
            });
      }
      if (proposal.transfer_role) {
        run(
          "UPDATE users SET role='admin',access_role='minister',position='部长' WHERE id=?",
          target.id,
        );
        run(
          "UPDATE users SET role='member',access_role='staff',position='离任部长' WHERE id=?",
          source.id,
        );
        record(
          db,
          null,
          user.id,
          '接收部长职务',
          `${source.nickname || source.name} → ${target.nickname || target.name}`,
        );
      }
      run(
        "UPDATE handover_proposals SET status='accepted',responded_at=? WHERE id=?",
        now(),
        proposal.id,
      );
      notify(run, {
        userId: source.id,
        type: 'handover-accepted',
        title: '交接已完成',
        content: `${target.nickname || target.name}已接收 ${tasks.length} 项任务${proposal.transfer_role ? '及部长职务' : ''}。`,
        dedupeKey: `handover-accepted:${proposal.id}`,
      });
      return { ok: true, taskCount: tasks.length, transferRole: Boolean(proposal.transfer_role) };
    });
  };
}
