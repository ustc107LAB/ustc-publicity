import { S } from '../state.js';
import { $, isMinister, isTaskManager } from '../ui.js';
import { renderTaskDiscussion, renderTaskLayout } from './detail-markup.js';

function renderDetail() {
  const task = S.detail;
  const myWork = task.slots.flatMap((slot) =>
    slot.claims
      .filter((claim) => claim.user_id === S.me.id && ['active', 'revision'].includes(claim.status))
      .map((claim) => ({ ...claim, slotName: slot.name })),
  );
  const done =
    task.complete ||
    task.slots.every(
      (slot) => slot.claims.filter((claim) => claim.status === 'approved').length >= slot.capacity,
    );
  const withdrawn = task.status === 'withdrawn';
  const late = !withdrawn && !done && Date.parse(task.deadline) < Date.now();
  const manager = isTaskManager(S.me) && (isMinister(S.me) || task.created_by === S.me.id);
  const context = {
    me: S.me,
    listReturn: S.listReturn,
    assistantEnabled: S.config.assistantEnabled,
    myWork,
    done,
    withdrawn,
    late,
    canManage: manager && !withdrawn && !done,
    canWithdraw: isMinister(S.me) && !withdrawn && !done,
    canCopy: manager,
  };
  const main = $('#main');
  main.innerHTML = renderTaskLayout(task, context);

  const participants = new Map([[task.created_by, '任务负责人']]);
  const versions = [];
  for (const slot of task.slots)
    for (const claim of slot.claims) {
      participants.set(claim.user_id, claim.nickname || claim.name);
      for (const version of claim.submissions)
        versions.push({ ...version, slotName: slot.name, author: claim.nickname || claim.name });
    }
  main
    .querySelector?.('.detail-body')
    ?.insertAdjacentHTML('beforeend', renderTaskDiscussion(task, S.me, participants, versions));
}

export { renderDetail };
