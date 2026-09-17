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

function renderTeam() {
  const { from, to } = beijingMonthRange(),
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
  const memberRows = S.stats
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
        '<tr><td><code>' +
        esc(u.studentId || '—') +
        '</code></td><td><strong>' +
        esc(u.nickname || u.name) +
        '</strong></td><td>' +
        esc(u.name) +
        '</td><td>' +
        esc(roleLabel(u)) +
        '</td><td>' +
        esc(statusLabels[u.status] || u.status || '已通过') +
        '</td><td>' +
        u.active +
        ' 项</td><td>' +
        u.plannedHours +
        ' 小时</td><td>' +
        u.pending +
        ' 项</td><td>' +
        u.completed +
        ' 项</td><td>' +
        u.actualHours +
        ' 小时</td><td>' +
        action +
        '</td></tr>'
      );
    })
    .join('');
  $('#main').innerHTML =
    '<div class="page-heading row wrap"><div><div class="eyebrow">TEAM &amp; ACCESS</div><h1>成员工作量与账号管理</h1><p class="muted">审核成员注册申请，并查看工作投入与账号状态。</p></div><button data-action="nav" data-view="review">查看待审核成果</button></div><section class="card"><div class="row wrap"><div><h2>待审核注册</h2><p class="muted">申请人审核通过后，才能登录并接取任务。</p></div><span class="badge review">' +
    pending.length +
    ' 份申请</span></div><div class="registration-list">' +
    registrationRows +
    '</div></section><section class="card"><h2 class="section-title">成员工作记录</h2><div class="table-wrap"><table><thead><tr><th>学号</th><th>昵称</th><th>姓名</th><th>职位</th><th>账号状态</th><th>在手岗位</th><th>预计投入</th><th>待审核成果</th><th>已验收</th><th>实际累计投入</th><th>账号操作</th></tr></thead><tbody>' +
    memberRows +
    '</tbody></table></div></section><section class="card export-card"><div class="row wrap"><div><h2>导出工作记录</h2><p class="muted">导出指定日期区间内的操作记录和成果明细，包含所有成员。</p></div><span class="badge">Excel 工作簿</span></div><form data-form="export"><div class="split"><label>开始日期<input type="date" name="from" value="' +
    from +
    '" required></label><label>结束日期<input type="date" name="to" value="' +
    to +
    '" required></label></div><div class="form-error" role="alert"></div><button class="primary" type="submit">下载 Excel</button></form></section><section class="card backup-card"><div class="row wrap"><div><h2>数据备份与恢复</h2><p class="muted">完整备份包含 SQLite 工作数据、账号资料和所有已上传附件。下载后请保存到部门受控位置。</p></div><span class="badge">ZIP 完整备份</span></div><div class="actions"><button class="primary" data-action="backup">下载完整备份</button></div><p class="small">恢复前必须停止服务；使用包内的恢复说明或 <code>node scripts/restore-backup.mjs</code> 校验并恢复。恢复脚本会先创建本机回滚副本。</p></section><p class="muted section-title">实际投入采用已验收成果的最后一版累计填报，不把修改版本重复累加。工时仅供分工参考。</p>';
}

export { renderTeam };
