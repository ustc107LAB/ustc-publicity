import {
  MAX_ATTACHMENT_BYTES,
  MAX_JSON_UPLOAD_BYTES,
  MAX_MULTIPART_UPLOAD_BYTES,
  TASK_ATTACHMENT_EXTENSIONS,
} from '../attachments.mjs';
import { body, isMultipart, multipart } from '../http-body.mjs';
import { id, now, record, transaction } from '../store.mjs';
import { fail, link, number, str } from '../validation.mjs';
import { requireMinister, requireTaskOwnerOrMinister } from '../permissions.mjs';
import { notify } from '../notifications.mjs';
import { remember, replay, requestKey } from '../idempotency.mjs';

export function createTaskClaimRoutes({ db, get, all, run, domain, attachmentService, uploadDir }) {
  return async function taskClaims({ req, path, method, user, beforeWrite, internalInput }) {
    const claimMatch = path.match(/^\/api\/slots\/([^/]+)\/claim$/);
    if (claimMatch && method === 'POST')
      return transaction(db, () => {
        beforeWrite?.();
        const slot = get(
          'SELECT s.*,t.deadline,t.status FROM slots s JOIN tasks t ON t.id=s.task_id WHERE s.id=? AND s.deleted_at IS NULL',
          claimMatch[1],
        );
        if (!slot) fail(404, '岗位不存在');
        domain.requireActive(domain.taskExists(slot.task_id));
        if (Date.parse(slot.deadline) <= Date.now()) fail(409, '任务已截止，不能继续认领');
        return domain.createClaim(slot, user, user, '认领岗位', slot.name);
      });

    const actionMatch = path.match(/^\/api\/claims\/([^/]+)\/(submit|withdraw|cancel|review)$/);
    if (!actionMatch || method !== 'POST') return;
    const [, claimId, action] = actionMatch;
    const key = action === 'submit' ? requestKey(req) : null;
    if (key) {
      const saved = replay(get, user.id, `claim-submit:${claimId}`, key);
      if (saved) return saved;
    }
    const uploaded = action === 'submit' && isMultipart(req);
    const parsed = uploaded
      ? await multipart(req, {
          uploadDir,
          maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
          maxFileBytes: MAX_ATTACHMENT_BYTES,
        })
      : null;
    const input = uploaded
      ? { ...parsed.fields, hours: Number(parsed.fields.hours), attachments: parsed.files }
      : internalInput || (await body(req, action === 'submit' ? MAX_JSON_UPLOAD_BYTES : 32768));
    const claimQuery =
      'SELECT c.*,s.task_id,s.name AS slot_name FROM claims c JOIN slots s ON s.id=c.slot_id WHERE c.id=?';
    // Attachment files move on disk outside the transaction; the write callback
    // re-validates and persists metadata in one transaction.
    const submitWork = async () => {
      const claim = get(claimQuery, claimId);
      if (!claim) fail(404, '认领记录不存在');
      if (claim.user_id !== user.id) fail(403, '只能操作自己认领的工作');
      domain.requireActive(domain.taskExists(claim.task_id));
      if (!['active', 'revision'].includes(claim.status)) fail(409, '当前状态不能提交，请刷新查看');
      const note = str(input.note, '完成说明', 4000, true),
        url = link(input.link),
        hours = number(input.hours, '累计实际工时', 0.1, 200),
        changeSummary = str(input.changeSummary, '本次修改', 1000, true);
      const required = JSON.parse(domain.taskExists(claim.task_id).checklist_json || '[]');
      const confirmed =
        input.checklistDone === undefined
          ? []
          : Array.isArray(input.checklistDone)
            ? input.checklistDone
            : [input.checklistDone];
      if (
        confirmed.some((item) => typeof item !== 'string') ||
        new Set(confirmed).size !== confirmed.length ||
        confirmed.length !== required.length ||
        confirmed.some((item) => !required.includes(item))
      )
        fail(400, '请确认当前任务交付清单的每一项');
      const store = uploaded
        ? attachmentService.withUploadedAttachments
        : attachmentService.withStoredAttachments;
      return store(
        input.attachments ?? input.attachment,
        user,
        (attachments) =>
          transaction(db, () => {
            beforeWrite?.();
            const prior = replay(get, user.id, `claim-submit:${claimId}`, key);
            if (prior) return prior;
            const current = get(claimQuery, claimId);
            if (!current) fail(404, '认领记录不存在');
            domain.requireActive(domain.taskExists(current.task_id));
            if (!['active', 'revision'].includes(current.status))
              fail(409, '当前状态不能提交，请刷新查看');
            const currentChecklist = JSON.parse(
              domain.taskExists(current.task_id).checklist_json || '[]',
            );
            if (JSON.stringify(currentChecklist) !== JSON.stringify(required))
              fail(409, '任务交付清单已更新，请刷新后确认再提交');
            if (!note && !url && !attachments.length)
              fail(400, '请至少提交文字说明、作品链接或一个附件');
            const version = get(
              'SELECT COALESCE(MAX(version),0)+1 AS n FROM submissions WHERE claim_id=?',
              current.id,
            ).n;
            run(
              'INSERT INTO submissions (id,claim_id,version,note,link,hours,created_at,checklist_json,change_summary) VALUES (?,?,?,?,?,?,?,?,?)',
              id(),
              current.id,
              version,
              note,
              url,
              hours,
              now(),
              JSON.stringify(required),
              changeSummary,
            );
            const submissionId = get(
              'SELECT id FROM submissions WHERE claim_id=? AND version=?',
              current.id,
              version,
            ).id;
            attachmentService.persist(attachments);
            attachments.forEach((attachment, position) =>
              run(
                'INSERT INTO submission_attachments VALUES (?,?,?)',
                submissionId,
                attachment.id,
                position,
              ),
            );
            run("UPDATE claims SET status='submitted',updated_at=? WHERE id=?", now(), current.id);
            record(
              db,
              current.task_id,
              user.id,
              '提交成果',
              `${current.slot_name} · 第 ${version} 版`,
            );
            // Tell the task owner a new version is waiting, unless they submitted it themselves.
            const ownerTask = domain.taskExists(current.task_id);
            if (ownerTask.created_by !== user.id)
              notify(run, {
                userId: ownerTask.created_by,
                taskId: ownerTask.id,
                claimId: current.id,
                submissionId,
                type: 'review-pending',
                title: '有新的成果待审核',
                content:
                  '《' +
                  ownerTask.title +
                  '》的「' +
                  current.slot_name +
                  '」收到 ' +
                  (user.nickname || user.name) +
                  ' 提交的第 ' +
                  version +
                  ' 版成果，等待验收。',
                dedupeKey: 'review-pending:' + submissionId,
              });
            return remember(run, user.id, `claim-submit:${claimId}`, key, {
              version,
              submissionId,
            });
          }),
        TASK_ATTACHMENT_EXTENSIONS,
      );
    };
    try {
      if (action === 'submit') return await submitWork();
      return transaction(db, () => {
        beforeWrite?.();
        const claim = get(claimQuery, claimId);
        if (!claim) fail(404, '认领记录不存在');
        if (!['review', 'cancel'].includes(action) && claim.user_id !== user.id)
          fail(403, '只能操作自己认领的工作');
        domain.requireActive(domain.taskExists(claim.task_id));
        if (action === 'withdraw') {
          if (!['active', 'revision'].includes(claim.status))
            fail(409, '当前状态不能退出，请先联系部长');
          const reason = str(input.reason, '退出原因', 500);
          run(
            "UPDATE claims SET status='withdrawn',cancelled_by_task=0,cancelled_by_manager=0,updated_at=? WHERE id=?",
            now(),
            claim.id,
          );
          record(db, claim.task_id, user.id, '退出岗位', `${claim.slot_name}：${reason}`);
          return { ok: true };
        }
        if (action === 'cancel') {
          requireMinister(user);
          if (
            claim.status !== 'active' ||
            get('SELECT 1 FROM submissions WHERE claim_id=?', claim.id)
          )
            fail(409, '只能取消尚未提交成果的认领');
          const reason = str(input.reason, '取消说明', 500, true);
          run(
            "UPDATE claims SET status='withdrawn',cancelled_by_task=0,cancelled_by_manager=1,updated_at=? WHERE id=?",
            now(),
            claim.id,
          );
          const owner = get('SELECT name FROM users WHERE id=?', claim.user_id);
          record(
            db,
            claim.task_id,
            user.id,
            '取消成员认领',
            `${claim.slot_name} · ${owner.name}${reason ? '：' + reason : ''}`,
          );
          const task = domain.taskExists(claim.task_id);
          notify(run, {
            userId: claim.user_id,
            taskId: claim.task_id,
            type: 'claim-cancelled',
            title: '部长已取消你的岗位认领',
            content:
              '《' +
              task.title +
              '》的「' +
              claim.slot_name +
              '」认领已取消，岗位名额已释放。' +
              (reason ? ' 说明：' + reason : ''),
            dedupeKey: 'claim-cancelled:' + claim.id,
          });
          return { ok: true };
        }
        requireTaskOwnerOrMinister(domain.taskExists(claim.task_id), user);
        if (claim.status !== 'submitted') fail(409, '当前没有待审核成果');
        if (!['approved', 'revision'].includes(input.decision)) fail(400, '审核结果无效');
        const note = str(input.note, '审核意见', 2000, input.decision === 'approved');
        const submission = get(
          'SELECT * FROM submissions WHERE claim_id=? ORDER BY version DESC LIMIT 1',
          claim.id,
        );
        if (input.submissionId !== submission.id) fail(409, '成果版本已更新，请刷新后再审核');
        run(
          'INSERT INTO reviews VALUES (?,?,?,?,?,?)',
          id(),
          submission.id,
          user.id,
          input.decision,
          note,
          now(),
        );
        run('UPDATE claims SET status=?,updated_at=? WHERE id=?', input.decision, now(), claim.id);
        const owner = get('SELECT name FROM users WHERE id=?', claim.user_id);
        record(
          db,
          claim.task_id,
          user.id,
          input.decision === 'approved' ? '确认完成' : '退回修改',
          `${claim.slot_name} · ${owner.name} · 第 ${submission.version} 版${note ? '：' + note : ''}`,
        );
        const reviewedTask = domain.taskExists(claim.task_id);
        notify(run, {
          userId: claim.user_id,
          taskId: claim.task_id,
          claimId: claim.id,
          submissionId: submission.id,
          type: input.decision === 'approved' ? 'review-approved' : 'review-revision',
          title: input.decision === 'approved' ? '成果已验收通过' : '成果需要修改',
          content:
            '《' +
            reviewedTask.title +
            '》的「' +
            claim.slot_name +
            '」' +
            (input.decision === 'approved' ? '已验收通过。' : '被退回修改。') +
            (note ? ' 审核意见：' + note : ''),
          dedupeKey: 'review:' + submission.id,
        });
        if (input.decision === 'approved') {
          const sourceSlot = get('SELECT capacity FROM slots WHERE id=?', claim.slot_id);
          const approved = get(
            "SELECT COUNT(*) AS n FROM claims WHERE slot_id=? AND status='approved'",
            claim.slot_id,
          ).n;
          if (approved >= sourceSlot.capacity) {
            const downstream = all(
              `SELECT c.id AS claim_id,c.user_id,s.name AS slot_name
               FROM slots s JOIN claims c ON c.slot_id=s.id
               WHERE s.depends_on_slot_id=? AND s.deleted_at IS NULL AND c.status IN ('active','revision')`,
              claim.slot_id,
            );
            for (const next of downstream)
              notify(run, {
                userId: next.user_id,
                taskId: claim.task_id,
                claimId: next.claim_id,
                submissionId: submission.id,
                type: 'handoff-ready',
                title: '前置岗位已交付',
                content: `《${reviewedTask.title}》的「${claim.slot_name}」已完成验收，你的「${next.slot_name}」可以继续推进。`,
                dedupeKey: `handoff-ready:${submission.id}:${next.user_id}`,
              });
          }
        }
        return { ok: true };
      });
    } catch (error) {
      if (uploaded) await attachmentService.removeIncomingUploads(parsed.files);
      throw error;
    }
  };
}
