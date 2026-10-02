import { S } from '../state.js';
import { $, esc, fmt, roleLabel } from '../ui.js';

export function beijingMonthRange(value = new Date()) {
  const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
      })
        .formatToParts(value)
        .filter((part) => ['year', 'month'].includes(part.type))
        .map((part) => [part.type, part.value]),
    ),
    lastDay = new Date(Date.UTC(Number(parts.year), Number(parts.month), 0)).getUTCDate();
  return {
    from: `${parts.year}-${parts.month}-01`,
    to: `${parts.year}-${parts.month}-${String(lastDay).padStart(2, '0')}`,
  };
}

function operationsCard(operations) {
  if (!operations) return '';
  const size = (value) => `${(Number(value || 0) / 1024 / 1024).toFixed(1)} MiB`;
  const waiting = (time) => {
    if (!time) return '';
    const hours = Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 3600000));
    return ` · 最久 ${hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`}`;
  };
  const backup = operations.backup;
  const latest = backup.latestArchive?.time || backup.lastSuccess;
  const indexFailures = operations.indexing.find((entry) => entry.status === 'failed')?.count || 0;
  const estimatedArchive = operations.databaseBytes + operations.attachments.bytes;
  const drill = operations.restoreDrill;
  return `<section class="card operations-card"><div class="row wrap"><div><h2>运行状态</h2><p class="muted">数据容量、备份和待处理事项。这里显示当前服务的状态。</p></div><button data-action="reload">刷新</button></div><div class="stats-grid"><div><strong>${size(operations.databaseBytes)}</strong><span>数据库逻辑大小</span></div><div><strong>${size(operations.attachments.bytes)}</strong><span>${operations.attachments.count} 份附件</span></div><div><strong>${operations.pendingReviews.count}</strong><span>待审核成果${waiting(operations.pendingReviews.oldest)}</span></div><div><strong>${operations.blockers.count}</strong><span>受阻岗位${waiting(operations.blockers.oldest)}</span></div></div><p class="small">${backup.enabled ? `自动备份：${latest ? `最近一次 ${fmt(latest)}` : '尚无成功记录'}，保留 ${backup.retention} 份` : '自动备份未配置'}${backup.lastError ? ` · 最近失败：${esc(backup.lastError)}` : ''}</p><p class="small">最近恢复演练：${drill ? `${fmt(drill.createdAt)} · ${esc(drill.operatorName)} · ${esc(drill.note)}` : '未记录'} <button type="button" data-action="restore-drill-record">记录演练结果</button></p><p class="small">资料索引失败 ${indexFailures} 项 · 近 24 小时模型连接失败 ${operations.providerErrors.count} 次 · 请求错误 ${operations.metrics.errors} 次 · 慢请求 ${operations.metrics.slowRequests} 次</p>${operations.assistant ? `<p class="small">共享模型：${operations.assistant.unlimitedInFlight ? `不限长度回答占用中，自 ${fmt(operations.assistant.unlimitedStartedAt)} 起，其他共享请求需等待` : '可接收请求'} · 当前预留 ${Number(operations.assistant.reservedTokens || 0).toLocaleString('zh-CN')} token</p>` : ''}<p class="small">部署版本 ${esc(operations.release.version)} · ${operations.release.releasedAt ? `发布于 ${fmt(operations.release.releasedAt)}` : '发布时间未标记'} · 服务启动于 ${fmt(operations.metrics.startedAt)}</p>${estimatedArchive >= operations.archiveLimitBytes * 0.8 ? '<p class="notice">数据已接近完整备份的 1 GiB 上限，请规划扩容与异地备份。</p>' : ''}</section>`;
}

function renderTeam() {
  const { from, to } = S.teamRange || beijingMonthRange(),
    pending = S.registrations || [],
    statusLabels = { pending: '待审核', approved: '已通过', rejected: '已退回', deleted: '已停用' };
  const registrationRows = pending.length
    ? pending
        .map(
          (u) =>
            '<article class="registration-row"><div><strong>' +
            esc(u.nickname || u.name) +
            '</strong><span class="muted"> ' +
            esc(u.name) +
            ' · ' +
            esc(u.studentId) +
            ' · ' +
            esc(u.position) +
            '</span><time class="small">提交于 ' +
            fmt(u.createdAt) +
            '</time></div><button class="primary" data-action="registration-review" data-id="' +
            esc(u.id) +
            '">审核申请</button></article>',
        )
        .join('')
    : '<p class="muted">暂无待审核注册申请。</p>';
  const members = S.stats
    .filter(
      (u) =>
        !S.teamQuery ||
        [u.name, u.nickname, u.studentId]
          .join(' ')
          .toLowerCase()
          .includes(S.teamQuery.trim().toLowerCase()),
    )
    .sort((a, b) =>
      S.teamSort === 'name'
        ? a.name.localeCompare(b.name, 'zh-CN')
        : (Number(b[S.teamSort]) || 0) - (Number(a[S.teamSort]) || 0),
    );
  const memberRows = members
    .map((u) => {
      const action =
        u.accessRole === 'minister'
          ? '<span class="badge">部长账号</span>'
          : u.status === 'deleted'
            ? '<button class="danger" data-action="purge-user" data-id="' +
              esc(u.id) +
              '">永久删除记录</button>'
            : '<div class="actions"><button data-action="change-access-role" data-id="' +
              esc(u.id) +
              '">调整职务</button><button data-action="reset-password" data-id="' +
              esc(u.id) +
              '">重置密码</button><button class="danger" data-action="delete-user" data-id="' +
              esc(u.id) +
              '">停用账号</button></div>';
      return (
        '<tr><td data-label="学号"><code>' +
        esc(u.studentId || '—') +
        '</code></td><td data-label="昵称"><strong>' +
        esc(u.nickname || u.name) +
        '</strong></td><td data-label="姓名">' +
        esc(u.name) +
        '</td><td data-label="职位">' +
        esc(roleLabel(u)) +
        '</td><td data-label="账号状态">' +
        esc(statusLabels[u.status] || u.status || '已通过') +
        '</td><td data-label="在手岗位">' +
        u.active +
        ' 项</td><td data-label="预计投入">' +
        u.plannedHours +
        ' 小时</td><td data-label="待审核成果">' +
        u.pending +
        ' 项</td><td data-label="已验收">' +
        u.completed +
        ' 项</td><td data-label="实际累计投入">' +
        u.actualHours +
        ' 小时</td><td data-label="账号操作">' +
        action +
        '</td></tr>'
      );
    })
    .join('');
  $('#main').innerHTML =
    '<div class="page-heading row wrap"><div><h1>成员工作量与账号管理</h1><p class="muted">审核成员注册申请，并查看工作投入与账号状态。</p></div><button data-action="nav" data-view="review">查看待审核成果</button></div><section class="card"><div class="row wrap"><div><h2>待审核注册</h2><p class="muted">申请人审核通过后，才能登录并接取任务。</p></div><span class="badge review">' +
    pending.length +
    ' 份申请</span></div><div class="registration-list">' +
    registrationRows +
    '</div></section><section class="card"><h2 class="section-title">成员工作记录</h2><p class="small">在手与待审核数量为当前状态；已验收数量和工时' +
    (S.teamRange ? '按最新成果提交日期筛选：' + esc(from) + ' 至 ' + esc(to) : '统计全部历史') +
    '。</p><div class="toolbar"><input id="team-search" aria-label="搜索成员" placeholder="搜索姓名、昵称、学号…" value="' +
    esc(S.teamQuery) +
    '"><label>排序<select id="team-sort">' +
    [
      ['active', '在手岗位多的优先'],
      ['pending', '待审核多的优先'],
      ['actualHours', '已验收工时多的优先'],
      ['name', '按姓名'],
    ]
      .map(
        ([value, label]) =>
          '<option value="' +
          value +
          '" ' +
          (S.teamSort === value ? 'selected' : '') +
          '>' +
          label +
          '</option>',
      )
      .join('') +
    '</select></label></div><form data-form="team-range" class="range-form"><label>开始日期<input type="date" name="from" required value="' +
    from +
    '"></label><label>结束日期<input type="date" name="to" required value="' +
    to +
    '"></label><div class="form-error" role="alert"></div><button type="submit">应用期间</button><button type="button" data-action="team-range-clear">全部历史</button></form><div class="table-wrap"><table class="member-table"><thead><tr><th>学号</th><th>昵称</th><th>姓名</th><th>职位</th><th>账号状态</th><th>在手岗位</th><th>预计投入</th><th>待审核成果</th><th>已验收</th><th>实际累计投入</th><th>账号操作</th></tr></thead><tbody>' +
    (memberRows || '<tr><td colspan="11">没有符合条件的成员</td></tr>') +
    '</tbody></table></div></section><section class="card export-card"><div class="row wrap"><div><h2>导出工作记录</h2><p class="muted">导出所选期间的操作记录与各版成果（按提交时间），包含所有成员；成员表只累计已验收的最新版本，两者用途不同。</p></div><span class="badge">Excel 工作簿</span></div><form data-form="export"><div class="split"><label>开始日期<input type="date" name="from" value="' +
    from +
    '" required></label><label>结束日期<input type="date" name="to" value="' +
    to +
    '" required></label></div><div class="form-error" role="alert"></div><button class="primary" type="submit">下载 Excel</button></form></section><section class="card backup-card"><div class="row wrap"><div><h2>数据备份与恢复</h2><p class="muted">完整备份包含 SQLite 工作数据、账号资料和所有已上传附件。下载后请保存到部门受控位置。</p></div><span class="badge">ZIP 完整备份</span></div><div class="actions"><button class="primary" data-action="backup">下载完整备份</button></div><p class="small">恢复前必须停止服务；使用包内的恢复说明或 <code>node scripts/restore-backup.mjs</code> 校验并恢复。恢复脚本会先创建本机回滚副本。</p></section><p class="muted section-title">实际投入采用已验收成果的最后一版累计填报，不把修改版本重复累加。工时仅供分工参考。</p>';
  $('#main')
    .querySelector?.('.export-card')
    ?.insertAdjacentHTML(
      'beforebegin',
      operationsCard(S.operations) +
        `<section class="card"><h2>学期总结与换届</h2><p class="muted">核对完成、逾期、返工和未结事项。任务或部长职务交接需由接收人确认。</p><div class="actions"><button data-action="semester-report">生成学期报告</button><button data-action="handover-start">发起交接</button></div>${(
          S.handoverOutbox || []
        )
          .filter((item) => item.status === 'pending')
          .map(
            (item) =>
              `<p class="small">待 ${esc(item.targetNickname || item.targetName)} 确认：${item.tasks.length} 项任务${item.transferRole ? '及部长职务' : ''} <button data-action="handover-cancel" data-id="${esc(item.id)}">撤销邀请</button></p>`,
          )
          .join('')}</section>`,
    );
}

export { renderTeam };
