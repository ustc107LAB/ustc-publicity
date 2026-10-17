import { S } from './state.js';
import { esc, isMinister, isTaskManager } from './ui.js';

// Completion belongs to an account in this browser, and survives logout.
const storagePrefix = 'publicity:onboarding:v1:';
const seenThisSession = new Set();
let active = null;

export function onboardingKey(userId) {
  return storagePrefix + encodeURIComponent(userId);
}

export function onboardingSteps(user, config) {
  return [
    {
      title: '欢迎来到宣传部协作台',
      description: '花一分钟熟悉任务认领、成果提交和日常协作，让每一份付出都有记录。',
      location: '从任务到成果，一起完成',
      flow: ['找到任务', '认领岗位', '提交成果', '审核完成'],
      tip: '可以随时跳过。以后在「新手引导」入口重新播放。',
    },
    {
      title: '在任务大厅找到适合你的工作',
      description:
        '搜索任务，按状态筛选，再进入详情查看要求、截止时间和岗位名额。确认能完成后，点击对应岗位的「认领」。',
      location: '任务大厅 → 任务详情 → 岗位认领',
      flow: ['阅读要求', '确认截止时间', '选择岗位'],
      tip: isTaskManager(user)
        ? '你也可以发布任务，填写岗位、工作量与验收要求；管理入口会按任务权限显示。'
        : '岗位满员或任务已结束时无法认领；先查看要求，再安排自己的时间。',
    },
    {
      title: '在我的工作中推进和提交成果',
      description:
        '认领后，到「我的工作」查看待提交、待审核和需修改的工作。在任务详情提交文字、链接或附件；收到修改意见后，修改并重新提交。',
      location: '我的工作 → 任务详情 → 提交成果',
      flow: ['待提交', '待审核', '需修改 / 已完成'],
      tip: '月视图可以查看安排；「历史参与」保留已退出、被取消或任务结束后的参与记录。',
    },
    ...(isTaskManager(user)
      ? [
          {
            title: '审核成果，及时给出反馈',
            description:
              '从「成果审核」进入待审核队列，阅读成果和附件后，通过验收或填写修改意见。审核完成后，成员可以查看结果。',
            location: '成果审核 → 查看成果 → 通过或要求修改',
            flow: ['阅读成果', '给出意见', '确认审核'],
            tip: isMinister(user)
              ? '「成员与账号」还可以处理入部申请、查看工作量和进行换届交接。'
              : '副部长只能管理和审核自己负责的任务，其他任务仍可作为成员参与。',
          },
        ]
      : []),
    {
      title: '从工作资料中查找和复用',
      description:
        '在「工作资料」搜索部门资料、参考文件和历史成果，进入成果库查看可复用的优秀内容，减少重复准备。',
      location: '工作资料 → 资料列表 / 成果库',
      flow: ['搜索资料', '阅读参考', '复用成果'],
      tip: config.assistantEnabled
        ? '「问问小宣」可以协助查找信息、梳理思路和生成草稿。请核对生成内容，Work 操作需要你确认后才执行。'
        : '引用资料前，先确认内容和当前任务要求一致。',
    },
    {
      title: '留意通知，现在可以开始了',
      description:
        '「通知中心」汇总任务指派、审核结果与截止提醒，点击通知可以回到相关工作。个人信息页可修改资料、密码和提醒设置。',
      location: '通知中心 · 个人信息',
      flow: ['查看通知', '回到任务', '继续协作'],
      tip: '电脑侧栏、手机底部「更多」和「个人信息」页都有新手引导入口，随时可以重新播放。',
    },
  ];
}

function hasSeen(userId) {
  if (seenThisSession.has(userId)) return true;
  try {
    return localStorage.getItem(onboardingKey(userId)) === 'done';
  } catch {
    return false;
  }
}

export function stopOnboarding(remember = false) {
  if (!active) return;
  const { dialog, userId, previousFocus } = active;
  active = null;
  if (remember) {
    seenThisSession.add(userId);
    try {
      localStorage.setItem(onboardingKey(userId), 'done');
    } catch {
      // Private/blocked storage still allows replay and remembers this session.
    }
  }
  dialog.close();
  dialog.remove();
  const focusTarget = [
    previousFocus,
    document.querySelector('[data-action="mobile-more"]'),
    document.querySelector('.profile-trigger'),
  ].find((element) => element?.isConnected && !element.disabled && element.getClientRects().length);
  focusTarget?.focus({ preventScroll: true });
}

function renderStep() {
  if (!active) return;
  if (S.me?.id !== active.userId) return stopOnboarding();
  const { dialog, steps, index } = active;
  const step = steps[index],
    last = index === steps.length - 1;
  dialog.innerHTML = `<div class="onboarding-top"><span class="onboarding-label">新手引导</span><span class="onboarding-count" aria-live="polite">${index + 1} / ${steps.length}</span><button type="button" class="onboarding-skip" data-tour="skip" aria-label="跳过新手引导">跳过引导 ×</button></div><div class="onboarding-visual" aria-hidden="true"><span class="onboarding-number">${String(index + 1).padStart(2, '0')}</span><div class="onboarding-flow">${step.flow.map((text) => `<span>${esc(text)}</span>`).join('')}</div></div><div class="onboarding-body"><p class="onboarding-location">${esc(step.location)}</p><h2 id="onboarding-title" tabindex="-1">${esc(step.title)}</h2><p id="onboarding-description">${esc(step.description)}</p><p class="onboarding-tip">${esc(step.tip)}</p></div><footer class="onboarding-footer"><div class="onboarding-dots" aria-hidden="true">${steps.map((_, i) => `<span class="${i === index ? 'active' : ''}"></span>`).join('')}</div><div class="onboarding-controls"><button type="button" data-tour="previous" ${index ? '' : 'disabled'}>上一步</button><button type="button" class="primary" data-tour="next">${last ? '开始使用' : '下一步 →'}</button></div></footer>`;
  dialog.querySelector('h2').focus({ preventScroll: true });
  dialog.scrollTop = 0;
}

export function startOnboarding({ automatic = false, trigger } = {}) {
  const user = S.me;
  if (!user || (automatic && hasSeen(user.id))) return false;
  // Never cover an in-progress form or an existing tour.
  if (active || document.querySelector('#dialog[open]')) return false;
  const dialog = document.createElement('dialog');
  dialog.id = 'onboarding';
  dialog.className = 'onboarding';
  dialog.setAttribute('aria-labelledby', 'onboarding-title');
  dialog.setAttribute('aria-describedby', 'onboarding-description');
  active = {
    dialog,
    userId: user.id,
    steps: onboardingSteps(user, S.config),
    index: 0,
    // The shared click handler disables the trigger while running an action.
    // Chromium can blur it immediately, so keep the explicit launch button.
    previousFocus: trigger || document.activeElement,
  };
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    stopOnboarding(true);
  });
  dialog.addEventListener('click', (event) => {
    const action = event.target.closest('[data-tour]')?.dataset.tour;
    if (!action || !active) return;
    if (action === 'skip') return stopOnboarding(true);
    if (action === 'previous') active.index = Math.max(0, active.index - 1);
    if (action === 'next') {
      if (active.index === active.steps.length - 1) return stopOnboarding(true);
      active.index++;
    }
    renderStep();
  });
  document.body.append(dialog);
  renderStep();
  dialog.showModal();
  dialog.querySelector('h2').focus({ preventScroll: true });
  return true;
}
