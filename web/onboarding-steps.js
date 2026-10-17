import { isMinister, isTaskManager } from './ui.js';

const nav = (view) => `[data-action="nav"][data-view="${view}"]`;
const more = (id) => ({
  id,
  mobileOnly: true,
  selector: '[data-action="mobile-more"]',
  title: '先点手机底部的「更多」',
  description:
    '工作资料、成果审核等功能收在这个菜单里。点击高亮的「更多」，展开后再选择要进入的功能。',
  action: 'more',
});

export function onboardingSteps(user, config = {}) {
  return [
    {
      id: 'hall',
      selector: nav('all'),
      title: '先点这里，进入任务大厅',
      description:
        '点击高亮的「任务大厅」（手机上叫「任务」）开始。接下来跟着真实页面找入口；认领和提交作为位置演练，结束引导后再正式操作。',
    },
    {
      id: 'search',
      route: 'all',
      selector: '#search',
      input: true,
      title: '在这里搜索任务',
      description:
        '在高亮的搜索框输入活动名、标题或岗位关键词。下方任务会跟着筛选；看完后点击「下一步」。',
      next: '下一步：打开任务',
    },
    ...(isTaskManager(user)
      ? [
          {
            id: 'publish',
            route: 'all',
            selector: '[data-action="create"]',
            title: '需要安排工作时，点这里发布任务',
            description:
              '正式使用时点击「发布任务」，填写标题、工作要求、截止时间及岗位人数，再确认发布。这里先记住按钮的位置，继续查看成员如何参与。',
            hint: '位置演练 · 不会发布任务',
          },
        ]
      : []),
    {
      id: 'task',
      route: 'all',
      selector: '#cards .task-card [data-action="task"]',
      fallback: '#cards',
      action: 'task',
      title: '点击任务卡片上的按钮',
      description:
        '点击高亮的「查看并认领」或「查看任务详情」，进入这项任务。先读工作要求和截止时间，再决定认领哪个岗位。',
      empty:
        '现在还没有任务。以后任务会显示在高亮的列表区域；点击卡片右下角的「查看并认领」，就能进入详情。',
    },
    {
      id: 'claim',
      route: 'selected-task',
      selector: '[data-action="claim"]',
      fallback: '#task-slots, #cards',
      title: '岗位的「认领」按钮在这里',
      description:
        '核对岗位名称、剩余名额和截止时间后，正式使用时点击「认领」就能接下工作。现在点击高亮按钮仅继续引导。',
      empty:
        '这项任务当前没有可认领的岗位，或暂时没有任务。开放认领时，岗位区域会出现「认领」按钮；结束引导后再选择适合的工作。',
      hint: '位置演练 · 不会认领岗位',
      next: '下一步：找到我的工作',
    },
    {
      id: 'mine',
      selector: nav('mine'),
      title: '接着点「我的工作」',
      description:
        '认领成功后，就从这个入口回来处理任务。点击高亮的「我的工作」，查看你自己的进度。',
    },
    {
      id: 'my-task',
      route: 'mine',
      selector: 'my-task',
      fallback: '#main .filters, #cards',
      action: 'my-task',
      title: '从这里打开你要提交的任务',
      description:
        '点击高亮的「提交我的成果」或「修改并重交」，回到你认领的岗位。待提交、待审核和需修改可以用上方筛选切换。',
      empty:
        '你目前没有待提交的认领。认领后，任务会出现在这个页面，卡片右下角会显示「提交我的成果」；上方筛选可以查看不同进度。',
    },
    {
      id: 'submit',
      route: 'owned-task',
      selector: '[data-action="submit"], [data-action="choose-my-work"]',
      fallback: '#main .view-tabs, #cards',
      title: '用这个按钮提交成果',
      description:
        '正式使用时点击高亮的「提交成果」，填写累计实际工时，并提供完成说明、作品链接或附件，再点击「提交审核」。收到退回意见后仍从这里修改并重交。',
      empty:
        '你还没有需要提交的岗位。认领后，在「我的工作 → 工作列表」打开任务，再点击「提交我的成果」，填写工时和成果内容。',
      hint: '位置演练 · 不会提交成果',
    },
    ...(isTaskManager(user)
      ? [
          more('review-more'),
          {
            id: 'review-nav',
            menu: true,
            selector: nav('review'),
            title: '从这里进入成果审核',
            description: '点击高亮的「成果审核」，集中查看等待你处理的成果。',
            hint: isMinister(user)
              ? '部长可审核全部任务的成果'
              : '副部长只能管理和审核自己负责的任务',
          },
          {
            id: 'review',
            route: 'review',
            selector: '[data-action="queue-review"]',
            fallback: '.review-queue',
            title: '在这里逐份审核成果',
            description:
              '正式审核时点击「审核这份成果」，先阅读成果与附件，再选择通过或填写修改意见。',
            empty:
              '目前没有待审核成果。以后队列会显示在高亮区域，每份成果旁会出现「审核这份成果」按钮。',
            hint: '位置演练 · 不会改变审核结果',
          },
        ]
      : []),
    more('materials-more'),
    {
      id: 'materials-nav',
      menu: true,
      selector: nav('materials'),
      title: '点「工作资料」查找参考',
      description:
        '需要格式规范或优秀示例时，点击高亮的「工作资料」。手机上，这个入口位于刚打开的「更多」菜单里。',
    },
    {
      id: 'materials',
      route: 'materials',
      selector: '#material-search',
      input: true,
      title: '在这里搜索规范和参考资料',
      description: '输入资料名或文件名查找参考。搜索框上方的「成果库」可以查看历史优秀成果。',
      hint: config.assistantEnabled
        ? '需要整理思路时，也可以从「问问小宣」入口获得协助。'
        : '先看资料要求，再开始制作成果。',
    },
    {
      id: 'notifications',
      selector: nav('notifications'),
      title: '点这里查看任务提醒',
      description:
        '高亮的「通知中心」会汇总指派、审核结果和截止提醒。点击这个入口，通知中的「查看任务」可带你回到相关工作。',
    },
    {
      id: 'profile',
      route: 'notifications',
      selector: '.profile-trigger',
      title: '点右上角头像，打开个人信息',
      description:
        '想修改昵称、头像、密码或提醒设置，就点击高亮的头像。新手引导的重播入口也在个人信息页。',
    },
    {
      id: 'replay',
      route: 'account',
      selector: '#main [data-action="onboarding"]',
      title: '以后在这里重新播放',
      description:
        '记不清入口时，点击高亮的「重新播放引导」。电脑侧栏与手机「更多」也保留了入口。现在可以结束引导，回到刚才的页面。',
      next: '完成引导，回到原页面',
    },
  ];
}
