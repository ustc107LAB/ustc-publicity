import {
  MAX_ATTACHMENT_BYTES,
  MAX_JSON_UPLOAD_BYTES,
  MAX_MULTIPART_UPLOAD_BYTES,
  TASK_ATTACHMENT_EXTENSIONS,
} from '../attachments.mjs';
import { body, isMultipart, multipart } from '../http-body.mjs';
import { id, now, record, transaction } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { taskInput } from '../tasks/input.mjs';
import {
  requireMinister,
  requireTaskManager,
  requireTaskOwnerOrMinister,
} from '../permissions.mjs';
import { notify } from '../notifications.mjs';
import { remember, replay, requestKey } from '../idempotency.mjs';

export function createTaskManagementRoutes({
  db,
  get,
  all,
  run,
  domain,
  attachmentService,
  uploadDir,
}) {
  const saveMaterials = (taskId, materialIds) => {
    if (materialIds.length > 20) fail(400, '最多关联 20 条资料');
    for (const materialId of materialIds)
      if (!get('SELECT 1 FROM work_materials WHERE id=?', materialId))
        fail(400, '关联资料已被删除，请重新选择');
    run('DELETE FROM task_materials WHERE task_id=?', taskId);
    for (const materialId of materialIds)
      run('INSERT INTO task_materials VALUES (?,?)', taskId, materialId);
  };
  const attachmentRowsFor = (taskId) =>
    all(
      `SELECT a.* FROM task_attachments ta JOIN attachments a ON a.id=ta.attachment_id WHERE ta.task_id=? ORDER BY ta.position`,
      taskId,
    );
  const linkAttachments = (taskId, attachments, start = 0) => {
    attachments.forEach((attachment, index) =>
      run('INSERT INTO task_attachments VALUES (?,?,?)', taskId, attachment.id, start + index),
    );
  };
  const readTaskInput = async (req, internalInput) => {
    if (internalInput) return { input: taskInput(internalInput) };
    if (!isMultipart(req)) return { input: taskInput(await body(req, MAX_JSON_UPLOAD_BYTES)) };
    const parsed = await multipart(req, {
      uploadDir,
      maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    try {
      return {
        input: taskInput({ ...parsed.fields, attachments: parsed.files }),
        uploaded: parsed.files,
      };
    } catch (error) {
      await attachmentService.removeIncomingUploads(parsed.files);
      throw error;
    }
  };
  const storeAttachments = (uploaded, values, user, write) =>
    (uploaded
      ? attachmentService.withUploadedAttachments
      : attachmentService.withStoredAttachments)(values, user, write, TASK_ATTACHMENT_EXTENSIONS);
  const attachmentStillUsed = (attachmentId) =>
    get(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM task_attachments WHERE attachment_id=?) OR EXISTS(SELECT 1 FROM submission_attachments WHERE attachment_id=?) OR EXISTS(SELECT 1 FROM work_material_attachments WHERE attachment_id=?) OR EXISTS(SELECT 1 FROM users WHERE avatar_attachment_id=?)`,
      attachmentId,
      attachmentId,
      attachmentId,
      attachmentId,
    );

  return async function taskManagement({ req, path, method, user, beforeWrite, internalInput }) {
    if (path === '/api/tasks' && method === 'POST') {
      requireTaskManager(user);
      const key = requestKey(req);
      const saved = replay(get, user.id, 'task-create', key);
      if (saved) return saved;
      const { input, uploaded } = await readTaskInput(req, internalInput);
      return await storeAttachments(uploaded, input.attachments, user, (appended) =>
        transaction(db, () => {
          beforeWrite?.();
          const prior = replay(get, user.id, 'task-create', key);
          if (prior) return prior;
          if (input.removeAttachments.length) fail(400, '新任务不能移除附件');
          let reused = [];
          if (input.sourceTaskId) {
            const source = domain.taskExists(input.sourceTaskId);
            requireTaskOwnerOrMinister(source, user);
            const available = new Map(
              attachmentRowsFor(source.id).map((attachment) => [attachment.id, attachment]),
            );
            if (input.reuseAttachments.some((attachmentId) => !available.has(attachmentId)))
              fail(400, '待复制附件不属于来源任务');
            reused = input.reuseAttachments.map((attachmentId) => available.get(attachmentId));
          } else if (input.reuseAttachments.length) {
            fail(400, '复制附件时必须提供来源任务');
          }
          if (reused.length + appended.length > 5) fail(400, '每个任务最多保留 5 个附件');
          const taskId = id();
          run(
            'INSERT INTO tasks (id,title,description,deadline,reference,created_by,created_at,status,checklist_json) VALUES (?,?,?,?,?,?,?,?,?)',
            taskId,
            input.title,
            input.description,
            input.deadline,
            input.reference,
            user.id,
            now(),
            'active',
            JSON.stringify(input.checklist || []),
          );
          run(
            'UPDATE tasks SET original_creator_id=?,original_creator_name=? WHERE id=?',
            user.id,
            user.nickname || user.name,
            taskId,
          );
          saveMaterials(taskId, input.materialIds || []);
          input.slots.forEach((slot) =>
            run(
              'INSERT INTO slots (id,task_id,name,capacity,hours,stage_deadline) VALUES (?,?,?,?,?,?)',
              id(),
              taskId,
              slot.name,
              slot.capacity,
              slot.hours,
              slot.stageDeadline ?? null,
            ),
          );
          attachmentService.persist(appended);
          linkAttachments(taskId, [...reused, ...appended]);
          record(
            db,
            taskId,
            user.id,
            '发布任务',
            input.title +
              (reused.length + appended.length
                ? ` · 附 ${reused.length + appended.length} 个文件`
                : ''),
          );
          return remember(run, user.id, 'task-create', key, { id: taskId });
        }),
      );
    }

    const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && method === 'PUT') {
      const task = domain.taskExists(taskMatch[1]);
      requireTaskOwnerOrMinister(task, user);
      domain.requireMutable(task);
      const { input, uploaded } = await readTaskInput(req, internalInput);
      const result = await storeAttachments(uploaded, input.attachments, user, (appended) =>
        transaction(db, () => {
          beforeWrite?.();
          const currentTask = domain.taskExists(task.id);
          requireTaskOwnerOrMinister(currentTask, user);
          domain.requireMutable(currentTask);
          if (input.revision !== null && input.revision !== currentTask.revision)
            fail(
              409,
              '任务已有新的修改。你的填写内容仍在窗口中，请核对后刷新任务再编辑',
              'task_revision_conflict',
              { revision: currentTask.revision },
            );
          if (input.sourceTaskId || input.reuseAttachments.length)
            fail(400, '编辑任务时不能复制其他任务的附件');
          const existing = domain.slotsFor(task.id),
            existingById = new Map(existing.map((slot) => [slot.id, slot])),
            suppliedIds = new Set();
          for (const slot of input.slots) {
            if (slot.stageDeadline === undefined)
              slot.stageDeadline = existingById.get(slot.id)?.stage_deadline || null;
            if (slot.stageDeadline && Date.parse(slot.stageDeadline) > Date.parse(input.deadline))
              fail(400, '岗位阶段时间不能晚于任务截止时间');
          }
          for (const slot of input.slots) {
            if (!slot.id) continue;
            if (!existingById.has(slot.id)) fail(400, '岗位信息已过期，请刷新后重试');
            if (suppliedIds.has(slot.id)) fail(400, '岗位不能重复');
            suppliedIds.add(slot.id);
            const occupied = get(
              "SELECT COUNT(*) AS n FROM claims WHERE slot_id=? AND status!='withdrawn'",
              slot.id,
            ).n;
            if (slot.capacity < occupied)
              fail(
                409,
                `岗位“${existingById.get(slot.id).name}”现有 ${occupied} 人，不能减少到更少人数`,
              );
          }
          const removedSlots = existing.filter((slot) => !suppliedIds.has(slot.id));
          for (const slot of removedSlots) {
            const activeClaimCount = get(
              "SELECT COUNT(*) AS n FROM claims WHERE slot_id=? AND status!='withdrawn'",
              slot.id,
            ).n;
            if (activeClaimCount) fail(409, `岗位“${slot.name}”当前有人认领，不能删除`);
          }
          const currentAttachments = attachmentRowsFor(task.id),
            currentAttachmentsById = new Map(
              currentAttachments.map((attachment) => [attachment.id, attachment]),
            );
          if (
            input.removeAttachments.some(
              (attachmentId) => !currentAttachmentsById.has(attachmentId),
            )
          )
            fail(400, '待移除附件不属于这个任务');
          const retainedAttachments = currentAttachments.filter(
            (attachment) => !input.removeAttachments.includes(attachment.id),
          );
          if (retainedAttachments.length + appended.length > 5)
            fail(400, '每个任务最多保留 5 个附件');
          const oldMaterials = all(
            'SELECT material_id FROM task_materials WHERE task_id=? ORDER BY material_id',
            task.id,
          ).map((item) => item.material_id);
          input.materialIds ??= oldMaterials;
          input.checklist ??= JSON.parse(currentTask.checklist_json);
          const changes = [];
          if (currentTask.title !== input.title) changes.push(`任务标题改为「${input.title}」`);
          if (currentTask.description !== input.description)
            changes.push('工作要求已更新，请重新确认');
          if (currentTask.reference !== input.reference) changes.push('参考链接已更新');
          if (currentTask.deadline !== input.deadline) {
            const date = (value) =>
              new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
            changes.push(
              `截止时间从 ${date(currentTask.deadline)} 调整为 ${date(input.deadline)}（北京时间）`,
            );
          }
          if (
            removedSlots.length ||
            input.slots.some((slot) => {
              const old = existingById.get(slot.id);
              return (
                !old ||
                ['name', 'hours', 'capacity'].some((key) => old[key] !== slot[key]) ||
                old.stage_deadline !== slot.stageDeadline
              );
            })
          )
            changes.push('岗位安排已更新');
          if (input.removeAttachments.length || appended.length) changes.push('任务附件已更新');
          if (JSON.stringify(oldMaterials) !== JSON.stringify([...input.materialIds].sort()))
            changes.push('关联工作资料已更新');
          if (currentTask.checklist_json !== JSON.stringify(input.checklist))
            changes.push('交付清单已更新');
          saveMaterials(task.id, input.materialIds);
          run(
            'UPDATE tasks SET title=?,description=?,deadline=?,reference=?,checklist_json=?,revision=revision+1 WHERE id=?',
            input.title,
            input.description,
            input.deadline,
            input.reference,
            JSON.stringify(input.checklist),
            task.id,
          );
          input.slots.forEach((slot) => {
            if (slot.id)
              run(
                'UPDATE slots SET name=?,capacity=?,hours=?,stage_deadline=? WHERE id=?',
                slot.name,
                slot.capacity,
                slot.hours,
                slot.stageDeadline,
                slot.id,
              );
            else
              run(
                'INSERT INTO slots (id,task_id,name,capacity,hours,stage_deadline) VALUES (?,?,?,?,?,?)',
                id(),
                task.id,
                slot.name,
                slot.capacity,
                slot.hours,
                slot.stageDeadline,
              );
          });
          removedSlots.forEach((slot) =>
            run('UPDATE slots SET deleted_at=? WHERE id=?', now(), slot.id),
          );
          removedSlots.forEach((slot) =>
            run('UPDATE slots SET depends_on_slot_id=NULL WHERE depends_on_slot_id=?', slot.id),
          );
          input.removeAttachments.forEach((attachmentId) =>
            run(
              'DELETE FROM task_attachments WHERE task_id=? AND attachment_id=?',
              task.id,
              attachmentId,
            ),
          );
          const removedFiles = input.removeAttachments
            .filter((attachmentId) => !attachmentStillUsed(attachmentId))
            .map((attachmentId) => currentAttachmentsById.get(attachmentId));
          removedFiles.forEach((attachment) =>
            run('DELETE FROM attachments WHERE id=?', attachment.id),
          );
          retainedAttachments.forEach((attachment, position) =>
            run(
              'UPDATE task_attachments SET position=? WHERE task_id=? AND attachment_id=?',
              position,
              task.id,
              attachment.id,
            ),
          );
          attachmentService.persist(appended);
          linkAttachments(task.id, appended, retainedAttachments.length);
          record(
            db,
            task.id,
            user.id,
            '修改任务',
            changes.length ? changes.join('；') : '确认任务设置（内容未变化）',
          );
          if (changes.length) {
            const changeId = id();
            const recipients = all(
              "SELECT DISTINCT c.user_id FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND c.status!='withdrawn' AND c.user_id!=?",
              task.id,
              user.id,
            );
            for (const recipient of recipients)
              notify(run, {
                userId: recipient.user_id,
                taskId: task.id,
                type: 'task-updated',
                title: '任务要求有更新',
                content: `《${input.title}》：${changes.join('；')}。`,
                dedupeKey: `task-updated:${changeId}:${recipient.user_id}`,
              });
          }
          return { id: task.id, removedFiles };
        }),
      );
      await attachmentService.removeFiles(result.removedFiles);
      return { id: result.id };
    }

    const withdrawTaskMatch = path.match(/^\/api\/tasks\/([^/]+)\/withdraw$/);
    if (withdrawTaskMatch && method === 'POST') {
      requireMinister(user);
      const input = await body(req),
        reason = str(input.reason, '撤回说明', 500, true);
      return transaction(db, () => {
        const task = domain.taskExists(withdrawTaskMatch[1]);
        domain.requireMutable(task);
        const affected = all(
          "SELECT DISTINCT c.user_id FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND c.status IN ('active','revision','submitted')",
          task.id,
        );
        run("UPDATE tasks SET status='withdrawn' WHERE id=?", task.id);
        run(
          "UPDATE claims SET status='withdrawn',cancelled_by_task=1,cancelled_by_manager=0,updated_at=? WHERE status IN ('active','revision','submitted') AND slot_id IN (SELECT id FROM slots WHERE task_id=?)",
          now(),
          task.id,
        );
        affected.forEach((item) =>
          notify(run, {
            userId: item.user_id,
            taskId: task.id,
            type: 'task-withdrawn',
            title: '任务已撤回',
            content: '《' + task.title + '》已撤回，未完成的认领已归档，不再计入在手工作。',
            dedupeKey: 'task-withdrawn:' + task.id + ':' + item.user_id,
          }),
        );
        record(
          db,
          task.id,
          user.id,
          '撤回任务',
          (reason || '已停止任务并保留历史工作记录') +
            '；已归档 ' +
            affected.length +
            ' 项未完成认领',
        );
        return { ok: true };
      });
    }

    const assignableMembersMatch = path.match(/^\/api\/tasks\/([^/]+)\/assignable-members$/);
    if (assignableMembersMatch && method === 'GET') {
      const task = domain.taskExists(assignableMembersMatch[1]);
      requireTaskOwnerOrMinister(task, user);
      domain.requireMutable(task);
      return all(
        "SELECT student_id AS studentId,name,nickname,position FROM users WHERE role='member' AND status='approved' ORDER BY student_id",
      );
    }

    const assignMatch = path.match(/^\/api\/slots\/([^/]+)\/assign$/);
    if (assignMatch && method === 'POST') {
      const input = await body(req),
        studentId = str(input.studentId, '学号', 10);
      if (!/^[A-Z]{2}[0-9]{8}$/.test(studentId))
        fail(400, '学号必须是两位大写字母加 8 位数字，例如 PB25331945');
      return transaction(db, () => {
        const slot = get(
          'SELECT s.*,t.deadline,t.status FROM slots s JOIN tasks t ON t.id=s.task_id WHERE s.id=? AND s.deleted_at IS NULL',
          assignMatch[1],
        );
        if (!slot) fail(404, '岗位不存在');
        const task = domain.taskExists(slot.task_id);
        requireTaskOwnerOrMinister(task, user);
        domain.requireActive(task);
        if (Date.parse(slot.deadline) <= Date.now()) fail(409, '任务已截止，请先修改截止时间');
        const member = get(
          "SELECT * FROM users WHERE student_id=? AND role='member' AND status='approved'",
          studentId,
        );
        if (!member) fail(404, '找不到已通过审核的该学号成员');
        const assigned = domain.createClaim(
          slot,
          member,
          user,
          '指派岗位',
          `${slot.name} · ${member.name}（${studentId}）`,
        );
        notify(run, {
          userId: member.id,
          taskId: task.id,
          claimId: assigned.id,
          type: 'assignment',
          title: '你获得了一项任务指派',
          content: '《' + task.title + '》的「' + slot.name + '」已指派给你。',
          dedupeKey: 'assignment:' + assigned.id,
        });
        return assigned;
      });
    }
  };
}
