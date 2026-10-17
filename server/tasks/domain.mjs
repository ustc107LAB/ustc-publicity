import { id, now, record } from '../store.mjs';
import { fail } from '../validation.mjs';
import { canManageTask } from '../permissions.mjs';

export function taskState(task, { complete, pending, capacity, filled }) {
  return {
    status:
      task.status === 'withdrawn'
        ? '已撤回'
        : complete
          ? '已完成'
          : pending
            ? '待审核'
            : filled < capacity
              ? '待认领'
              : '进行中',
    overdue: task.status === 'active' && !complete && Date.parse(task.deadline) < Date.now(),
  };
}

export function createTaskDomain({ db, get, all, run }) {
  const taskExists = (taskId) => {
    const task = get('SELECT * FROM tasks WHERE id=?', taskId);
    if (!task) fail(404, '任务不存在');
    return task;
  };
  const slotsFor = (taskId) =>
    all('SELECT * FROM slots WHERE task_id=? AND deleted_at IS NULL ORDER BY rowid', taskId);
  const claimsFor = (taskId) =>
    all(
      'SELECT c.* FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=? AND s.deleted_at IS NULL',
      taskId,
    );
  const completeFrom = (slots, claims) =>
    slots.length > 0 &&
    slots.every(
      (slot) =>
        claims.filter((claim) => claim.slot_id === slot.id && claim.status === 'approved').length >=
        slot.capacity,
    );
  const isComplete = (taskId) => completeFrom(slotsFor(taskId), claimsFor(taskId));
  const requireMutable = (task) => {
    if (task.status !== 'active') fail(409, '任务已撤回，不能再修改');
    if (isComplete(task.id)) fail(409, '任务已结项，不能修改或删除');
  };
  const requireActive = (task) => {
    if (task.status !== 'active') fail(409, '任务已撤回，不能继续操作');
    if (isComplete(task.id)) fail(409, '任务已结项，不能继续操作');
  };
  const taskDetail = (taskId, user) => {
    const task = taskExists(taskId),
      taskManageableByUser = canManageTask(user, task);
    const slots = slotsFor(taskId),
      taskAttachments = all(
        `SELECT a.id,a.original_name,a.mime,a.size FROM task_attachments ta JOIN attachments a ON a.id=ta.attachment_id WHERE ta.task_id=? ORDER BY ta.position`,
        taskId,
      );
    // One query per collection for the whole task instead of one per claim/submission.
    const claims = all(
      'SELECT c.*,u.name,u.nickname,u.student_id FROM claims c JOIN slots s ON s.id=c.slot_id JOIN users u ON u.id=c.user_id WHERE s.task_id=? AND s.deleted_at IS NULL ORDER BY c.created_at',
      taskId,
    );
    const submissions = all(
      `SELECT s.*,r.decision,r.note AS review_note,r.created_at AS reviewed_at,reviewer.name AS reviewer_name,reviewer.nickname AS reviewer_nickname,reviewer.position AS reviewer_position,reviewer.access_role AS reviewer_access_role FROM submissions s JOIN claims c ON c.id=s.claim_id JOIN slots sl ON sl.id=c.slot_id LEFT JOIN reviews r ON r.submission_id=s.id LEFT JOIN users reviewer ON reviewer.id=r.user_id WHERE sl.task_id=? AND sl.deleted_at IS NULL ORDER BY s.version DESC`,
      taskId,
    );
    const attachments = all(
      `SELECT sa.submission_id AS submissionId,a.id,a.original_name,a.mime,a.size FROM submission_attachments sa JOIN attachments a ON a.id=sa.attachment_id JOIN submissions s ON s.id=sa.submission_id JOIN claims c ON c.id=s.claim_id JOIN slots sl ON sl.id=c.slot_id WHERE sl.task_id=? AND sl.deleted_at IS NULL ORDER BY sa.submission_id,sa.position`,
      taskId,
    );
    const attachmentsBySubmission = new Map();
    for (const attachment of attachments) {
      const list = attachmentsBySubmission.get(attachment.submissionId) || [];
      list.push({
        id: attachment.id,
        original_name: attachment.original_name,
        mime: attachment.mime,
        size: attachment.size,
      });
      attachmentsBySubmission.set(attachment.submissionId, list);
    }
    const submissionsByClaim = new Map();
    for (const submission of submissions) {
      const list = submissionsByClaim.get(submission.claim_id) || [];
      list.push({
        ...submission,
        checklist: JSON.parse(submission.checklist_json || '[]'),
        attachments: attachmentsBySubmission.get(submission.id) || [],
      });
      submissionsByClaim.set(submission.claim_id, list);
    }
    const slotsById = new Map(slots.map((slot) => [slot.id, slot]));
    const approvedBySlot = new Map();
    for (const claim of claims) {
      if (claim.status !== 'approved') continue;
      const count = approvedBySlot.get(claim.slot_id) || 0;
      approvedBySlot.set(claim.slot_id, count + 1);
    }
    const detailSlots = slots.map((slot) => {
      const slotClaims = claims.filter((claim) => claim.slot_id === slot.id);
      const predecessor = slotsById.get(slot.depends_on_slot_id);
      const handoffReady = predecessor
        ? (approvedBySlot.get(predecessor.id) || 0) >= predecessor.capacity
        : true;
      const handoffSubmission =
        handoffReady && predecessor
          ? submissions.find(
              (submission) =>
                submission.decision === 'approved' &&
                claims.some(
                  (claim) => claim.id === submission.claim_id && claim.slot_id === predecessor.id,
                ),
            )
          : null;
      return {
        ...slot,
        predecessorName: predecessor?.name || null,
        handoffReady,
        handoffSubmissionId: handoffSubmission?.id || null,
        filled: slotClaims.filter((claim) => claim.status !== 'withdrawn').length,
        claims: slotClaims.map((claim) => {
          const claimSubmissions = submissionsByClaim.get(claim.id) || [];
          return {
            ...claim,
            blocker_reason:
              taskManageableByUser || claim.user_id === user.id ? claim.blocker_reason : '',
            submissions:
              taskManageableByUser || claim.user_id === user.id
                ? claimSubmissions
                : claimSubmissions.filter((submission) => submission.decision === 'approved'),
          };
        }),
      };
    });
    const events = all(
      `SELECT e.*,u.name FROM events e JOIN users u ON u.id=e.user_id WHERE e.task_id=? AND (?=1 OR e.user_id=? OR e.action='发布任务') ORDER BY e.rowid DESC`,
      taskId,
      taskManageableByUser ? 1 : 0,
      user.id,
    );
    const comments = all(
      `SELECT tc.id,tc.submission_id AS submissionId,tc.user_id AS userId,tc.content,tc.created_at AS createdAt,
       tc.anchor_type AS anchorType,tc.anchor_text AS anchorText,tc.anchor_attachment_id AS anchorAttachmentId,
       tc.anchor_page AS anchorPage,tc.anchor_x AS anchorX,tc.anchor_y AS anchorY,
       tc.resolution_status AS resolutionStatus,tc.resolved_at AS resolvedAt,tc.resolved_by AS resolvedBy,
       u.name,u.nickname,s.version,sl.name AS slotName,c.user_id AS submissionAuthorId
       FROM task_comments tc JOIN users u ON u.id=tc.user_id
       LEFT JOIN submissions s ON s.id=tc.submission_id
       LEFT JOIN claims c ON c.id=s.claim_id
       LEFT JOIN slots sl ON sl.id=c.slot_id
       LEFT JOIN reviews r ON r.submission_id=s.id
       WHERE tc.task_id=? AND (tc.submission_id IS NULL OR ?=1 OR c.user_id=? OR r.decision='approved')
       ORDER BY tc.created_at DESC,tc.id DESC LIMIT 100`,
      taskId,
      taskManageableByUser ? 1 : 0,
      user.id,
    ).reverse();
    return {
      ...task,
      currentOwnerName: (() => {
        const owner = get('SELECT name,nickname FROM users WHERE id=?', task.created_by);
        return owner?.nickname || owner?.name || '';
      })(),
      checklist: JSON.parse(task.checklist_json || '[]'),
      comments,
      materials: all(
        'SELECT m.id,m.title,m.category,m.audience FROM task_materials tm JOIN work_materials m ON m.id=tm.material_id WHERE tm.task_id=? ORDER BY m.pinned DESC,m.title',
        taskId,
      ),
      attachments: taskAttachments,
      complete: completeFrom(slots, claims),
      slots: detailSlots,
      events,
    };
  };
  const taskSummaries = (user, ids = null, { includeHistory = false } = {}) => {
    if (ids && !ids.length) return [];
    const selected = ids ? ` WHERE id IN (${ids.map(() => '?').join(',')})` : '';
    const tasks = all(
      `SELECT * FROM tasks${selected} ORDER BY created_at DESC,rowid DESC`,
      ...(ids || []),
    );
    if (!tasks.length) return [];
    // Fetch slots and claims for every task at once; grouping in memory replaces
    // two queries per task with two queries per request.
    const slots = all(
      `SELECT s.*, (SELECT COUNT(*) FROM claims c WHERE c.slot_id=s.id AND c.status!='withdrawn') AS filled FROM slots s WHERE s.deleted_at IS NULL${ids ? ` AND s.task_id IN (${ids.map(() => '?').join(',')})` : ''} ORDER BY s.rowid`,
      ...(ids || []),
    );
    const claims = all(
      `SELECT c.*,s.task_id,s.name AS slot_name,(SELECT x.hours FROM submissions x WHERE x.claim_id=c.id ORDER BY x.version DESC LIMIT 1) AS actual_hours FROM claims c JOIN slots s ON s.id=c.slot_id WHERE ${includeHistory ? '1=1' : 's.deleted_at IS NULL'}${ids ? ` AND s.task_id IN (${ids.map(() => '?').join(',')})` : ''} ORDER BY c.rowid`,
      ...(ids || []),
    );
    const slotsByTask = new Map(),
      claimsBySlot = new Map(),
      claimsByTask = new Map();
    for (const slot of slots) {
      if (!slotsByTask.has(slot.task_id)) slotsByTask.set(slot.task_id, []);
      slotsByTask.get(slot.task_id).push(slot);
    }
    for (const claim of claims) {
      if (!claimsBySlot.has(claim.slot_id)) claimsBySlot.set(claim.slot_id, []);
      claimsBySlot.get(claim.slot_id).push(claim);
      if (!claimsByTask.has(claim.task_id)) claimsByTask.set(claim.task_id, []);
      claimsByTask.get(claim.task_id).push(claim);
    }
    return tasks.map((task) => {
      const taskSlots = slotsByTask.get(task.id) || [],
        taskClaims = taskSlots.flatMap((slot) => claimsBySlot.get(slot.id) || []),
        capacity = taskSlots.reduce((total, slot) => total + slot.capacity, 0),
        filled = taskSlots.reduce((total, slot) => total + slot.filled, 0),
        complete = completeFrom(taskSlots, taskClaims),
        mine = taskClaims.filter(
          (claim) => claim.user_id === user.id && claim.status !== 'withdrawn',
        ),
        taskManageableByUser = canManageTask(user, task);
      return {
        ...task,
        taskStatus: task.status,
        slots: taskSlots,
        capacity,
        filled,
        complete,
        ...taskState(task, {
          complete,
          capacity,
          filled,
          pending: taskClaims.some((claim) => claim.status === 'submitted'),
        }),
        mine,
        historyMine: (claimsByTask.get(task.id) || []).filter(
          (claim) =>
            claim.user_id === user.id &&
            (claim.status === 'withdrawn' || task.status === 'withdrawn' || complete),
        ),
        mineHours: mine.reduce((total, claim) => total + (claim.actual_hours || 0), 0),
        pending: taskManageableByUser
          ? taskClaims.filter((claim) => claim.status === 'submitted').length
          : mine.filter((claim) => claim.status === 'submitted').length,
        canManage: taskManageableByUser,
        reviewPending: taskManageableByUser
          ? taskClaims.filter((claim) => claim.status === 'submitted').length
          : 0,
      };
    });
  };
  const requireClaimable = (slot, target) => {
    if (
      get(
        "SELECT id FROM claims WHERE slot_id=? AND user_id=? AND status!='withdrawn'",
        slot.id,
        target.id,
      )
    )
      fail(409, '该成员已在这个岗位中');
    if (
      get("SELECT COUNT(*) AS n FROM claims WHERE slot_id=? AND status!='withdrawn'", slot.id).n >=
      slot.capacity
    )
      fail(409, '岗位已满，请先调整所需人数');
  };
  const createClaim = (slot, target, actor, action, detail) => {
    requireClaimable(slot, target);
    const claim = id();
    run(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at,cancelled_by_task) VALUES (?,?,?,?,?,?,?)',
      claim,
      slot.id,
      target.id,
      'active',
      now(),
      now(),
      0,
    );
    record(db, slot.task_id, actor.id, action, detail);
    return { id: claim };
  };
  const reviewQueue = (user) => {
    const items = all(
      `SELECT t.id AS taskId,t.title AS taskTitle,t.deadline,s.name AS slotName,c.id AS claimId,
      u.name,u.nickname,x.id AS submissionId,x.version,x.note,x.link,x.hours,x.change_summary AS changeSummary,x.created_at AS submittedAt,
      (SELECT old.id FROM submissions old WHERE old.claim_id=c.id AND old.version=x.version-1) AS previousSubmissionId,
      (SELECT old.note FROM submissions old WHERE old.claim_id=c.id AND old.version=x.version-1) AS previousText,
      (SELECT old.link FROM submissions old WHERE old.claim_id=c.id AND old.version=x.version-1) AS previousLink,
      (SELECT r.note FROM reviews r JOIN submissions old ON old.id=r.submission_id WHERE old.claim_id=c.id AND old.version<x.version AND r.decision='revision' ORDER BY old.version DESC LIMIT 1) AS previousNote
      FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id JOIN users u ON u.id=c.user_id
      JOIN submissions x ON x.claim_id=c.id AND x.version=(SELECT MAX(version) FROM submissions WHERE claim_id=c.id)
      WHERE c.status='submitted' AND t.status='active' AND s.deleted_at IS NULL AND (?='minister' OR ( ?='vice_minister' AND t.created_by=?))
      ORDER BY x.created_at,x.id`,
      user.access_role,
      user.access_role,
      user.id,
    );
    const attachments = all(
      `SELECT sa.submission_id,a.id,a.original_name,a.mime,a.size FROM submission_attachments sa JOIN attachments a ON a.id=sa.attachment_id
      JOIN submissions x ON x.id=sa.submission_id JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
      WHERE c.status='submitted' AND t.status='active' AND (?='minister' OR (?='vice_minister' AND t.created_by=?)) ORDER BY sa.position`,
      user.access_role,
      user.access_role,
      user.id,
    );
    const bySubmission = new Map();
    for (const attachment of attachments) {
      if (!bySubmission.has(attachment.submission_id))
        bySubmission.set(attachment.submission_id, []);
      bySubmission.get(attachment.submission_id).push(attachment);
    }
    return items.map((item) => ({
      ...item,
      attachments: bySubmission.get(item.submissionId) || [],
      previousAttachments: bySubmission.get(item.previousSubmissionId) || [],
    }));
  };
  return {
    reviewQueue,
    taskExists,
    slotsFor,
    isComplete,
    requireMutable,
    requireActive,
    taskDetail,
    taskSummaries,
    createClaim,
    requireClaimable,
  };
}
