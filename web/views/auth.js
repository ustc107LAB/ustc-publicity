import { S } from '../state.js';
import { $, esc } from '../ui.js';
import { stopOnboarding } from '../onboarding.js';
function renderAuth() {
  stopOnboarding();
  const requested = S.auth || 'login',
    setup = Boolean(S.config.setupRequired) && requested !== 'login',
    mode = setup ? 'setup' : requested === 'setup' ? 'login' : requested;
  // First-time setup is over once an admin exists; a stale 'setup' selection
  // must fall back to login instead of resurrecting the setup form.
  if (!setup && S.auth === 'setup') S.auth = 'login';
  const accountField =
    mode === 'login'
      ? '<label>学号或旧账号<input name="username" autocomplete="username" required placeholder="例如 PB25331945"></label>'
      : '<label>学号<input name="studentId" pattern="[A-Z]{2}[0-9]{8}" maxlength="10" required placeholder="两位大写字母＋8位数字，如 PB25331945"></label>';
  const profileFields =
    mode === 'login'
      ? ''
      : '<label>姓名<input name="name" maxlength="24" autocomplete="name" required placeholder="真实姓名"></label><label>申请职务<select name="position" required>' +
        (mode === 'setup' ? ['部长'] : ['干事', '副部长'])
          .map((p) => '<option value="' + esc(p) + '">' + esc(p) + '</option>')
          .join('') +
        '</select></label><label>昵称<input name="nickname" maxlength="24" autocomplete="nickname" required placeholder="在任务中展示的称呼"></label>';
  const passwordFields =
    '<label>密码<input name="password" type="password" minlength="10" maxlength="128" autocomplete="' +
    (mode === 'login' ? 'current-password' : 'new-password') +
    '" required placeholder="至少 10 个字符"></label>' +
    (mode === 'login'
      ? ''
      : '<label>确认密码<input name="passwordConfirm" type="password" minlength="10" maxlength="128" autocomplete="new-password" required placeholder="再次输入相同密码"></label>');
  const codeField =
    mode === 'login'
      ? ''
      : '<label>' +
        (mode === 'setup' ? '初始化码' : '部门邀请码（填写后免审核）') +
        '<input name="' +
        (mode === 'setup' ? 'setupCode' : 'inviteCode') +
        '" type="password" ' +
        (mode === 'setup' ? 'required' : '') +
        ' autocomplete="off" placeholder="' +
        (mode === 'setup'
          ? '查看本机的首次使用说明'
          : '填写正确的一次性邀请码可直接以干事身份加入') +
        '"></label>';
  const title = mode === 'setup' ? '创建部长账号' : mode === 'register' ? '加入宣传部' : '欢迎回来';
  const subtitle =
    mode === 'setup'
      ? '首次使用，建立你的部门工作空间。'
      : mode === 'register'
        ? '默认申请干事；不填邀请码时由部长审核并决定职务。使用有效邀请码将直接以干事身份加入。'
        : '使用学号登录宣传部协作台。';
  const authContent = S.config.demo
    ? '<h2>欢迎来到协作台</h2><p class="muted">选择一个身份，体验完整的部门协作流程。</p><div class="notice">本机演示环境 · 当前账号已预先审核，可直接体验任务流程。</div><div class="demo-accounts"><button class="primary" data-action="demo" data-account="minister">部长工作台 <small>全部任务管理 · 审核成果 · 查看成员工作量</small></button><button data-action="demo" data-account="member-a">林同学 · 副部长 <small>发布、指派和审核自己负责的任务</small></button><button data-action="demo" data-account="member-b">陈同学 · 干事 <small>认领工作 · 提交成果 · 查看我的记录</small></button></div>'
    : '<h2>' +
      title +
      '</h2><p class="muted">' +
      subtitle +
      '</p><div class="auth-tabs"><button data-action="auth" data-mode="login" class="' +
      (mode === 'login' ? 'primary' : 'ghost') +
      '">登录</button><button data-action="auth" data-mode="' +
      (S.config.setupRequired ? 'setup' : 'register') +
      '" class="' +
      (mode !== 'login' ? 'primary' : 'ghost') +
      '">' +
      (S.config.setupRequired ? '首次设置' : '干事注册') +
      '</button></div><form data-form="auth" data-mode="' +
      mode +
      '">' +
      accountField +
      profileFields +
      passwordFields +
      codeField +
      '<div class="form-error" role="alert"></div><button class="primary" type="submit">' +
      (mode === 'setup' ? '创建部长账号' : mode === 'register' ? '加入宣传部' : '登录协作台') +
      '</button></form>';
  $('#app').innerHTML =
    '<div class="auth"><section class="auth-story"><div class="brand"><span class="brand-mark">宣</span><div><div class="brand-name">宣传部协作台</div><div class="eyebrow">USTC · CYBERSPACE SECURITY</div></div></div><h1>一起把好想法<br>变成好作品。</h1><p>中国科学技术大学网络空间安全学院<br>学生会宣传部</p><div class="steps"><div class="step"><b>01</b><span>填写邀请码直接加入，或提交申请等待审核</span></div><div class="step"><b>02</b><span>发现任务，认领适合自己的工作</span></div><div class="step"><b>03</b><span>提交成果，让协作有据可循</span></div></div></section><section class="auth-form"><div class="auth-box">' +
    authContent +
    '<p class="auth-footer">请使用部门提供的网址登录；忘记密码请联系部长重置。</p></div></section></div>';
}
function renderPending(user) {
  $('#app').innerHTML =
    '<div class="auth"><section class="auth-story"><div class="brand"><span class="brand-mark">宣</span><div><div class="brand-name">宣传部协作台</div><div class="eyebrow">USTC · CYBERSPACE SECURITY</div></div></div><h1>申请已提交</h1><p>部长审核通过后，你就可以登录并接取任务。</p></section><section class="auth-form"><div class="auth-box"><h2>等待部长审核</h2><p class="muted">学号：' +
    esc(user.studentId) +
    ' · 职位：' +
    esc(user.position) +
    '</p><div class="notice">账号资料已保存。审核结果会影响登录和接取任务权限，请稍后使用学号登录。</div><button class="primary" data-action="auth" data-mode="login">返回登录</button></div></section></div>';
}

export { renderAuth, renderPending };
