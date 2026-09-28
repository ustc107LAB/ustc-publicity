import { esc, fmt } from '../ui.js';
import { modal } from '../actions/shared.js';

export function semesterLabel(value) {
  const match = String(value || '').match(/^(20\d{2})-(spring|autumn)$/);
  return match
    ? `${match[1]}年${match[2] === 'spring' ? '春季' : '秋季'}学期`
    : String(value || '');
}

export function showSemesterPicker() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: 'numeric',
    })
      .formatToParts(new Date())
      .filter((part) => ['year', 'month'].includes(part.type))
      .map((part) => [part.type, Number(part.value)]),
  );
  const current = `${parts.month <= 2 ? parts.year - 1 : parts.year}-${parts.month >= 3 && parts.month <= 8 ? 'spring' : 'autumn'}`;
  const selected = Number(current.slice(0, 4)) >= 2026 ? current : '2026-spring';
  const options = [];
  for (let year = Math.max(parts.year, 2026); year >= 2026; year--)
    for (const term of ['autumn', 'spring'])
      options.push(
        `<option value="${year}-${term}" ${selected === `${year}-${term}` ? 'selected' : ''}>${semesterLabel(`${year}-${term}`)}</option>`,
      );
  modal(
    '生成学期报告',
    `<form data-form="semester-report"><label>学期<select name="semester">${options.join('')}</select></label><p class="small">以任务截止时间归属学期；返工按退回审核次数统计。完成和逾期情况以当前记录计算。</p><div class="form-error" role="alert"></div><div class="actions"><button class="primary" type="submit">生成报告</button></div></form>`,
  );
}

export function renderSemesterReport(report) {
  const tasks = report.tasks
    .map(
      (task) =>
        `<tr><td><a href="#task/${encodeURIComponent(task.id)}">${esc(task.title)}</a></td><td>${esc(task.ownerName)}</td><td>${fmt(task.deadline)}</td><td>${task.status === 'withdrawn' ? '已撤回' : task.complete ? '已完成' : '未完成'}${task.late ? ' · 逾期' : ''}</td><td>${task.approved}/${task.capacity}</td><td>${task.revisionCount}</td><td>${task.blockers ? `${task.blockers} 项受阻` : ''}${task.pendingReviews ? ` ${task.pendingReviews} 项待审` : ''}</td></tr>`,
    )
    .join('');
  modal(
    `${esc(semesterLabel(report.semester))}报告`,
    `<div class="semester-report"><p class="small">${esc(report.from)} 至 ${esc(report.to)}（不含结束日） · 生成于 ${fmt(report.generatedAt)}</p><div class="stats-grid"><div class="card"><strong>${report.metrics.tasks}</strong><span>任务</span></div><div class="card"><strong>${report.metrics.completed}</strong><span>已完成</span></div><div class="card"><strong>${report.metrics.overdue}</strong><span>逾期</span></div><div class="card"><strong>${report.metrics.revisions}</strong><span>退回修改</span></div><div class="card"><strong>${report.metrics.open}</strong><span>未结事项</span></div></div><h3>代表作品</h3>${report.featured.length ? `<ul>${report.featured.map((work) => `<li><a href="#task/${encodeURIComponent(work.taskId)}/submission/${encodeURIComponent(work.submissionId)}">${esc(work.taskTitle)} · ${esc(work.author)}</a></li>`).join('')}</ul>` : '<p class="muted">本学期暂无标记的优秀成果。</p>'}<h3>任务与交接清单</h3><div class="table-wrap"><table><thead><tr><th>任务</th><th>当前负责人</th><th>截止</th><th>状态</th><th>验收名额</th><th>退回次数</th><th>待处理</th></tr></thead><tbody>${tasks || '<tr><td colspan="7">本学期暂无任务</td></tr>'}</tbody></table></div><div class="actions"><button type="button" data-action="semester-print">打印／保存报告</button><button type="button" data-action="semester-download">下载文本报告</button><button type="button" data-action="close">关闭</button></div></div>`,
    true,
  );
}

export function downloadSemesterReport(report) {
  const clean = (value) =>
    String(value ?? '')
      .replace(/[\r\n]+/g, ' ')
      .trim();
  const lines = [
    `# 宣传部 ${semesterLabel(report.semester)}报告`,
    '',
    `期间：${report.from} 至 ${report.to}（不含结束日）`,
    `生成：${report.generatedAt}`,
    '口径：任务按截止时间归属学期；退回修改按审核记录次数统计；状态以生成时记录为准。',
    '',
    `任务 ${report.metrics.tasks} 项，已完成 ${report.metrics.completed} 项，逾期 ${report.metrics.overdue} 项，退回修改 ${report.metrics.revisions} 次，未结 ${report.metrics.open} 项。`,
    '',
    '## 代表作品',
    ...report.featured.map(
      (work) =>
        `- ${clean(work.taskTitle)} · ${clean(work.author)}${work.publishedUrl ? ` · ${work.publishedUrl}` : ''}`,
    ),
    '',
    '## 任务与未结事项',
    ...report.tasks.map(
      (task) =>
        `- ${clean(task.title)}；当前负责人：${clean(task.ownerName)}；截止：${task.deadline}；${task.status === 'withdrawn' ? '已撤回' : task.complete ? '已完成' : '未完成'}${task.late ? '、逾期' : ''}；已验收 ${task.approved}/${task.capacity}；退回 ${task.revisionCount} 次；待审 ${task.pendingReviews}；受阻 ${task.blockers}。`,
    ),
    '',
  ];
  const url = URL.createObjectURL(
    new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `宣传部-${semesterLabel(report.semester)}-报告.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
