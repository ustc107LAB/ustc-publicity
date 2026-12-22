import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createAttachmentService, MB } from '../attachments.mjs';
import { encodePassword, checkPassword } from '../password.mjs';
import { transaction, record, id, now } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { body, isMultipart, multipart } from '../http-body.mjs';
import { accessRoleLabels, assignableAccessRole } from '../permissions.mjs';
import { createClientAddressResolver } from '../client-address.mjs';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const positions = ['部长', '副部长', '干事'];
const MAX_AVATAR_BYTES = 2 * MB;
const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  nickname: u.nickname || u.name,
  studentId: u.student_id || '',
  position: u.position || accessRoleLabels[u.access_role] || (u.role === 'admin' ? '部长' : '干事'),
  status: u.status || 'approved',
  role: u.role,
  accessRole: u.access_role || (u.role === 'admin' ? 'minister' : 'staff'),
  avatarUrl: u.avatar_attachment_id ? '/api/avatars/' + u.id : '',
});

function validateAvatar(files) {
  if (files.length > 1) fail(400, '一次只能上传一张头像');
  const avatar = files[0];
  if (!avatar) return;
  if (!/\.(png|jpe?g|webp)$/i.test(avatar.name || ''))
    fail(400, '头像仅支持 PNG、JPG/JPEG 或 WEBP 图片');
  if (avatar.type && !['image/png', 'image/jpeg', 'image/webp'].includes(avatar.type))
    fail(400, '头像图片类型不匹配');
}

// Sessions and login throttling belong to one app instance, never a global singleton.
export function createAccountRoutes({
  db,
  get,
  all,
  run,
  requireMinister,
  demo,
  inviteCode,
  setupCode,
  secureCookies,
  trustProxy = false,
  trustedProxyAddresses = [],
  throttleByIp = true,
  uploadDir,
}) {
  const clientAddress = createClientAddressResolver({
    trustProxy,
    trustedProxies: trustedProxyAddresses,
  });
  const attachmentService = createAttachmentService({ run, uploadDir });
  const cookieName = demo ? 'publicity_demo_session' : 'publicity_session';
  const inviteSettingKey = 'active_invite_code';
  function tokenOf(req) {
    return (
      ((req.headers.cookie || '').match(
        new RegExp('(?:^|;\\s*)' + cookieName + '=([a-f0-9]{64})(?:;|$)'),
      ) || [])[1] || ''
    );
  }
  function auth(req) {
    const token = tokenOf(req);
    if (token.length !== 64) fail(401, '请先登录');
    const user = get(
      "SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.hash=? AND s.expires>? AND u.status='approved'",
      hash(token),
      Date.now(),
    );
    if (!user) fail(401, '登录已过期，请重新登录');
    return user;
  }
  function session(user) {
    // Every login path must pass the same live account-status check.
    user = get('SELECT * FROM users WHERE id=?', user.id);
    if (!user || user.status !== 'approved') fail(403, '账号尚未审核通过或已停用');
    run('DELETE FROM sessions WHERE expires<=?', Date.now());
    const token = randomBytes(32).toString('hex');
    run('INSERT INTO sessions VALUES (?,?,?)', hash(token), user.id, Date.now() + 7 * 86400000);
    return { token, user: publicUser(user) };
  }
  const cookie = (res, token, maxAge = 604800) =>
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`,
    );
  function webSession(user, res) {
    const s = session(user);
    cookie(res, s.token);
    return { user: s.user };
  }
  function password(value) {
    if (typeof value !== 'string' || value.length < 10 || value.length > 128)
      fail(400, '密码需要 10–128 个字符');
    return value;
  }
  function username(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{3,32}$/.test(value))
      fail(400, '账号使用 3–32 位字母、数字、下划线、点或短横线');
    return value.toLowerCase();
  }
  function studentId(value) {
    if (typeof value !== 'string' || !/^[A-Z]{2}[0-9]{8}$/.test(value.trim()))
      fail(400, '学号必须是两位大写字母加 8 位数字，例如 PB25331945');
    return value.trim();
  }
  function legacyStudentId(value) {
    const digits = (BigInt('0x' + hash(value).slice(0, 12)) % 100000000n)
      .toString()
      .padStart(8, '0');
    return 'LG' + digits;
  }
  function position(value, fallback = '干事') {
    const result = value === undefined || value === '' ? fallback : str(value, '职位', 8);
    if (!positions.includes(result)) fail(400, '职位只能是部长、副部长或干事');
    return result;
  }
  function staffAccessRole(value) {
    const result = value === undefined || value === '' ? 'staff' : value;
    return assignableAccessRole(result);
  }
  function nickname(value, name) {
    return str(value === undefined || value === '' ? name : value, '昵称', 24);
  }
  function confirmPassword(pass, value, required = false) {
    if (required && typeof value !== 'string') fail(400, '请再次输入密码');
    if (value !== undefined && value !== pass) fail(400, '两次输入的密码不一致');
  }
  function currentInviteCode() {
    const saved = get('SELECT value FROM workspace_settings WHERE setting_key=?', inviteSettingKey);
    if (saved) return saved.value;
    if (typeof inviteCode !== 'string' || inviteCode.length < 16)
      fail(500, '服务器未配置有效的邀请码');
    run(
      'INSERT INTO workspace_settings (setting_key,value) VALUES (?,?)',
      inviteSettingKey,
      inviteCode,
    );
    return inviteCode;
  }
  function rotateInviteCode() {
    const replacement = randomBytes(24).toString('base64url');
    run(
      'INSERT INTO workspace_settings (setting_key,value) VALUES (?,?) ON CONFLICT(setting_key) DO UPDATE SET value=excluded.value',
      inviteSettingKey,
      replacement,
    );
  }
  function invitationAccepted(value) {
    if (value === undefined || value === '') return false;
    if (!matchesCode(value, currentInviteCode())) fail(403, '部门邀请码不正确或已失效');
    return true;
  }
  function nextAvailableStudentId(seed) {
    let candidate = legacyStudentId(seed),
      suffix = Number(candidate.slice(2));
    while (get('SELECT id FROM users WHERE student_id=?', candidate)) {
      suffix = (suffix + 1) % 100000000;
      candidate = 'LG' + String(suffix).padStart(8, '0');
    }
    return candidate;
  }
  const matchesCode = (value, expected) =>
    typeof value === 'string' &&
    expected.length >= 16 &&
    timingSafeEqual(Buffer.from(hash(value), 'hex'), Buffer.from(hash(expected), 'hex'));

  const attempts = new Map();
  function hitLimit(key) {
    const time = Date.now();
    for (const [id, bucket] of attempts) if (bucket.until < time) attempts.delete(id);
    const bucket = attempts.get(key) || { count: 0, until: time + 60000 };
    if (++bucket.count > 30) fail(429, '登录过于频繁，请一分钟后重试');
    attempts.set(key, bucket);
  }
  // Throttle per account and per source address: the account bucket stops targeted
  // brute force, the address bucket stops spraying. Behind a reverse proxy the
  // address is taken from X-Forwarded-For only when the TCP peer is a configured
  // proxy — see server/client-address.mjs — so a caller cannot mint a new bucket by
  // inventing a header value. Native Sites passes throttleByIp=false because all
  // visitors share the platform gateway peer address; native account buckets live
  // in isolate memory so failed logins never dirty and commit a workspace snapshot.
  function throttle(req, account) {
    if (account !== undefined && account !== null && account !== '')
      hitLimit('account:' + String(account).toLowerCase().slice(0, 64));
    const address = clientAddress.resolve(req);
    if (throttleByIp && address) hitLimit('ip:' + address);
  }

  async function login(b, res) {
    const accountInput = b.studentId ?? b.username,
      account = /^[A-Z]{2}[0-9]{8}$/.test(String(accountInput || ''))
        ? studentId(accountInput)
        : username(accountInput),
      pass = password(b.password);
    const credential = get('SELECT * FROM credentials WHERE username=?', account);
    // Use the same expensive hash path for unknown accounts.
    const encoded =
      credential?.password_hash || 'scrypt:00000000000000000000000000000000:' + '0'.repeat(128);
    if (!(await checkPassword(pass, encoded)) || !credential) fail(401, '账号或密码错误');
    if (
      get('SELECT password_hash FROM credentials WHERE user_id=?', credential.user_id)
        ?.password_hash !== encoded
    )
      fail(401, '登录凭据已变更，请重新登录');
    const user = get('SELECT * FROM users WHERE id=?', credential.user_id);
    if (user.status === 'pending') fail(403, '注册申请正在等待部长审核');
    if (user.status === 'rejected') fail(403, '注册申请已被退回，请联系部长');
    if (user.status === 'deleted') fail(403, '该账号已被删除');
    return webSession(user, res);
  }

  function registrationInput(b, isSetup) {
    const modern =
        !isSetup ||
        Object.hasOwn(b, 'studentId') ||
        Object.hasOwn(b, 'passwordConfirm') ||
        Object.hasOwn(b, 'nickname') ||
        Object.hasOwn(b, 'position'),
      account = modern ? studentId(b.studentId) : username(b.username),
      student = modern ? account : nextAvailableStudentId(account),
      name = str(b.name, '姓名', 24),
      nick = nickname(b.nickname, name),
      post = position(b.position, isSetup ? '部长' : '干事'),
      pass = password(b.password);
    confirmPassword(pass, b.passwordConfirm ?? b.confirmPassword ?? b.password2, modern);
    if (isSetup && !matchesCode(b.setupCode, setupCode)) fail(403, '初始化码不正确');
    if (isSetup && post !== '部长') fail(400, '首次设置的职位必须是部长');
    if (!isSetup && post === '部长') fail(400, '部长职务只能在首次设置时创建');
    return { account, student, name, nick, post, pass, isSetup };
  }

  // A rejected application may be resubmitted, but only with the original password.
  async function rejectedApplicationHash(student, pass) {
    const previous = get('SELECT * FROM users WHERE student_id=?', student);
    if (previous?.status !== 'rejected') return undefined;
    const previousHash = get(
      'SELECT password_hash FROM credentials WHERE user_id=?',
      previous.id,
    )?.password_hash;
    if (!previousHash || !(await checkPassword(pass, previousHash)))
      fail(403, '重新提交申请需使用原密码，忘记密码请联系部长');
    return previousHash;
  }

  function resubmitRejectedApplication(
    existing,
    { input, encoded, registration, previousHash, res },
  ) {
    const { account, student, name, nick } = input;
    if (existing.status !== 'rejected') fail(409, '这个学号已被注册或已提交申请');
    if (
      !previousHash ||
      get('SELECT password_hash FROM credentials WHERE user_id=?', existing.id)?.password_hash !==
        previousHash
    )
      fail(409, '账号资料已变更，请重新提交');
    if (
      get('SELECT user_id FROM credentials WHERE username=? AND user_id!=?', account, existing.id)
    )
      fail(409, '这个学号已被注册');
    run(
      "UPDATE users SET name=?,nickname=?,position=?,access_role='staff',status=? WHERE id=?",
      name,
      nick,
      registration.position,
      registration.status,
      existing.id,
    );
    run('UPDATE credentials SET password_hash=? WHERE user_id=?', encoded, existing.id);
    run('DELETE FROM sessions WHERE user_id=?', existing.id);
    record(db, null, existing.id, registration.action, `${student} · ${registration.position}`);
    if (registration.invited) rotateInviteCode();
    const user = {
      ...existing,
      name,
      nickname: nick,
      access_role: 'staff',
      position: registration.position,
      status: registration.status,
      student_id: student,
    };
    return registration.pending ? { pending: true, user: publicUser(user) } : webSession(user, res);
  }

  function createRegisteredUser({ input, encoded, registration, res }) {
    const { account, student, name, nick, post, isSetup } = input;
    if (get('SELECT username FROM credentials WHERE username=?', account))
      fail(409, '这个学号或账号已被使用');
    const user = {
      id: id(),
      name,
      role: isSetup ? 'admin' : 'member',
      access_role: isSetup ? 'minister' : 'staff',
      student_id: student,
      nickname: nick,
      position: isSetup ? post : registration.position,
      status: registration.status,
    };
    run(
      'INSERT INTO users (id,name,role,created_at,student_id,nickname,position,status,access_role) VALUES (?,?,?,?,?,?,?,?,?)',
      user.id,
      name,
      user.role,
      now(),
      user.student_id,
      user.nickname,
      user.position,
      user.status,
      user.access_role,
    );
    run('INSERT INTO credentials VALUES (?,?,?)', account, user.id, encoded);
    record(
      db,
      null,
      user.id,
      registration.action,
      isSetup ? '通过网页初始化' : `${student} · ${user.position}`,
    );
    if (registration.invited) rotateInviteCode();
    return registration.pending ? { pending: true, user: publicUser(user) } : webSession(user, res);
  }

  async function register(b, res, isSetup) {
    const input = registrationInput(b, isSetup),
      previousHash = isSetup ? undefined : await rejectedApplicationHash(input.student, input.pass),
      encoded = await encodePassword(input.pass);
    return transaction(db, () => {
      if (isSetup && get("SELECT id FROM users WHERE role='admin' LIMIT 1"))
        fail(409, '部长账号已创建，请登录');
      if (!isSetup && !get("SELECT id FROM users WHERE role='admin' LIMIT 1"))
        fail(409, '请等待部长完成初始化');
      // Check and consume the invitation inside the write transaction, so concurrent requests cannot share it.
      const invited = !isSetup && invitationAccepted(b.inviteCode),
        registration = {
          invited,
          pending: !isSetup && !invited,
          position: invited ? '干事' : input.post,
          action: isSetup ? '创建部长账号' : invited ? '使用邀请码注册' : '提交注册申请',
        };
      registration.status = registration.pending ? 'pending' : 'approved';
      const existing = get('SELECT * FROM users WHERE student_id=?', input.student);
      if (existing)
        return resubmitRejectedApplication(existing, {
          input,
          encoded,
          registration,
          previousHash,
          res,
        });
      return createRegisteredUser({ input, encoded, registration, res });
    });
  }

  async function demoLogin(req, res) {
    if (!demo) fail(404, '接口不存在');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
      fail(403, '演示仅限本机');
    const b = await body(req);
    throttle(req, b.account);
    const user = get('SELECT * FROM users WHERE id=?', str(b.account, '演示账号', 30));
    if (!user || !['minister', 'member-a', 'member-b'].includes(user.id)) fail(400, '演示账号无效');
    return webSession(user, res);
  }

  async function publicRoutes({ req, res, path, method }) {
    if (
      ['/api/web/login', '/api/web/register', '/api/web/setup'].includes(path) &&
      method === 'POST'
    ) {
      if (demo) fail(400, '演示环境请使用体验账号');
      const b = await body(req);
      throttle(req, b.studentId ?? b.username);
      if (path === '/api/web/login') return login(b, res);
      return register(b, res, path === '/api/web/setup');
    }
    if (path === '/api/web/demo' && method === 'POST') return demoLogin(req, res);
  }
  async function privateRoutes({ req, res, path, method, user }) {
    if (path === '/api/me' && method === 'GET') return publicUser(user);
    if (path === '/api/profile' && method === 'PUT') {
      const uploaded = isMultipart(req);
      const parsed = uploaded
        ? await multipart(req, {
            uploadDir,
            maxBytes: MAX_AVATAR_BYTES + 65536,
            maxFiles: 1,
            maxFileBytes: MAX_AVATAR_BYTES,
            fileField: 'avatar',
          })
        : null;
      const profile = uploaded ? parsed.fields : await body(req);
      try {
        if (uploaded) validateAvatar(parsed.files);
        const nextNickname =
          profile.nickname === undefined
            ? user.nickname || user.name
            : nickname(profile.nickname, user.name);
        const removeAvatar = profile.removeAvatar === true || profile.removeAvatar === 'true';
        if (removeAvatar && parsed?.files.length) fail(400, '请单独执行移除头像或上传新头像');
        let previousAvatar;
        const save = (attachments = []) =>
          transaction(db, () => {
            const current = get('SELECT * FROM users WHERE id=?', user.id);
            previousAvatar = current.avatar_attachment_id
              ? get('SELECT * FROM attachments WHERE id=?', current.avatar_attachment_id)
              : null;
            const nextAvatar =
              attachments[0]?.id ?? (removeAvatar ? null : current.avatar_attachment_id);
            if (attachments.length) attachmentService.persist(attachments);
            run(
              'UPDATE users SET nickname=?,avatar_attachment_id=? WHERE id=?',
              nextNickname,
              nextAvatar,
              user.id,
            );
            record(
              db,
              null,
              user.id,
              '更新个人资料',
              attachments.length
                ? '已更新昵称和头像'
                : removeAvatar
                  ? '已更新昵称并移除头像'
                  : '已更新昵称',
            );
            return {
              user: publicUser(get('SELECT * FROM users WHERE id=?', user.id)),
              avatarAttachmentId: nextAvatar,
            };
          });
        const updated = uploaded
          ? await attachmentService.withUploadedAttachments(parsed.files, user, save)
          : save();
        if (previousAvatar && previousAvatar.id !== updated.avatarAttachmentId) {
          run(
            'DELETE FROM attachments WHERE id=? AND NOT EXISTS(SELECT 1 FROM users WHERE avatar_attachment_id=?)',
            previousAvatar.id,
            previousAvatar.id,
          );
          await attachmentService.removeFiles([previousAvatar]);
        }
        return { user: updated.user };
      } catch (error) {
        if (uploaded) await attachmentService.removeIncomingUploads(parsed.files);
        throw error;
      }
    }
    if (path === '/api/logout' && method === 'POST') {
      run('DELETE FROM sessions WHERE hash=?', hash(tokenOf(req)));
      cookie(res, '', 0);
      return { ok: true };
    }
    if (path === '/api/invite' && method === 'GET') {
      requireMinister(user);
      return { inviteCode: demo ? '仅正式环境提供邀请码' : currentInviteCode() };
    }
    if (path === '/api/admin/registrations' && method === 'GET') {
      requireMinister(user);
      return all(
        "SELECT id,student_id AS studentId,name,nickname,position,status,created_at AS createdAt FROM users WHERE role='member' AND status='pending' ORDER BY created_at",
      );
    }
    const registrationReviewMatch = path.match(/^\/api\/admin\/registrations\/([^/]+)\/review$/);
    if (registrationReviewMatch && method === 'POST') {
      requireMinister(user);
      const b = await body(req),
        target = get('SELECT * FROM users WHERE id=?', registrationReviewMatch[1]);
      if (!target || target.role === 'admin') fail(404, '注册申请不存在');
      if (target.status !== 'pending') fail(409, '该注册申请已经处理');
      if (!['approved', 'rejected'].includes(b.decision)) fail(400, '审核结果无效');
      const note = str(b.note, '审核意见', 1000, b.decision === 'approved'),
        accessRole = b.decision === 'approved' ? staffAccessRole(b.accessRole) : 'staff';
      return transaction(db, () => {
        run(
          'INSERT INTO registration_reviews VALUES (?,?,?,?,?,?)',
          id(),
          target.id,
          user.id,
          b.decision,
          note,
          now(),
        );
        run(
          'UPDATE users SET status=?,access_role=?,position=? WHERE id=?',
          b.decision === 'approved' ? 'approved' : 'rejected',
          accessRole,
          accessRoleLabels[accessRole],
          target.id,
        );
        if (b.decision === 'rejected') run('DELETE FROM sessions WHERE user_id=?', target.id);
        record(
          db,
          null,
          user.id,
          b.decision === 'approved' ? '通过注册申请' : '退回注册申请',
          `${target.student_id} · ${target.name}${note ? '：' + note : ''}`,
        );
        return { ok: true };
      });
    }
    const resetPasswordMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/reset-password$/);
    if (resetPasswordMatch && method === 'POST') {
      requireMinister(user);
      const b = await body(req);
      const next = password(b.newPassword),
        confirmation = b.newPasswordConfirm ?? b.passwordConfirm;
      confirmPassword(next, confirmation, true);
      const encoded = await encodePassword(next);
      return transaction(db, () => {
        // Re-read inside the transaction. The target used to be read and validated
        // before the ~25ms scrypt call, so an account deleted or promoted during that
        // window still received a reset. Every other admin action re-reads here.
        const target = get('SELECT * FROM users WHERE id=?', resetPasswordMatch[1]);
        if (!target || target.role === 'admin') fail(404, '成员账号不存在');
        if (target.status === 'deleted') fail(409, '该账号已删除');
        if (!get('SELECT username FROM credentials WHERE user_id=?', target.id))
          fail(409, '该成员没有可用登录凭据');
        run('UPDATE credentials SET password_hash=? WHERE user_id=?', encoded, target.id);
        run('DELETE FROM sessions WHERE user_id=?', target.id);
        record(db, null, user.id, '重置成员密码', `${target.student_id} · ${target.name}`);
        return { ok: true };
      });
    }
    const deleteUserMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/delete$/);
    if (deleteUserMatch && method === 'POST') {
      requireMinister(user);
      return transaction(db, () => {
        const target = get('SELECT * FROM users WHERE id=?', deleteUserMatch[1]);
        if (
          !target ||
          target.role === 'admin' ||
          target.access_role === 'minister' ||
          target.id === user.id
        )
          fail(403, '不能删除部长账号');
        if (target.status === 'deleted') fail(409, '该账号已经删除');
        const unfinishedClaim = get(
          `SELECT c.id FROM claims c WHERE c.user_id=? AND c.status IN ('active','submitted','revision') LIMIT 1`,
          target.id,
        );
        if (unfinishedClaim)
          fail(409, '该成员仍有未结束的岗位，请先完成、退出、取消或撤回相关任务');
        run("UPDATE users SET status='deleted' WHERE id=?", target.id);
        run('DELETE FROM sessions WHERE user_id=?', target.id);
        run('DELETE FROM credentials WHERE user_id=?', target.id);
        record(
          db,
          null,
          user.id,
          '删除成员账号',
          `${target.student_id} · ${target.name}（历史工作记录保留）`,
        );
        return { ok: true };
      });
    }
    const purgeUserMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/purge$/);
    if (purgeUserMatch && method === 'POST') {
      requireMinister(user);
      const b = await body(req);
      if (b.confirmation !== '永久删除') fail(400, '请输入“永久删除”确认操作');
      const result = transaction(db, () => {
        const target = get('SELECT * FROM users WHERE id=?', purgeUserMatch[1]);
        if (
          !target ||
          target.role === 'admin' ||
          target.access_role === 'minister' ||
          target.id === user.id
        )
          fail(403, '不能永久删除部长账号');
        if (target.status !== 'deleted') fail(409, '只能永久删除已经停用的账号');

        const ownedAttachments = all('SELECT * FROM attachments WHERE created_by=?', target.id),
          reopenedClaims = all(
            `SELECT DISTINCT c.id FROM reviews r
             JOIN submissions s ON s.id=r.submission_id
             JOIN claims c ON c.id=s.claim_id
             WHERE r.user_id=? AND c.user_id!=? AND c.status IN ('approved','revision')
               AND s.version=(SELECT MAX(latest.version) FROM submissions latest WHERE latest.claim_id=c.id)`,
            target.id,
            target.id,
          ),
          transferredTasks = Number(
            run('UPDATE tasks SET created_by=? WHERE created_by=?', user.id, target.id).changes,
          ),
          transferredMaterials = Number(
            run('UPDATE work_materials SET created_by=? WHERE created_by=?', user.id, target.id)
              .changes,
          );

        run(
          `DELETE FROM notifications WHERE dedupe_key IN (
             SELECT 'review-pending:' || s.id FROM submissions s
             JOIN claims c ON c.id=s.claim_id WHERE c.user_id=?
           )`,
          target.id,
        );
        run('DELETE FROM reviews WHERE user_id=?', target.id);
        const changedAt = now();
        for (const claim of reopenedClaims)
          run(
            "UPDATE claims SET status='submitted',updated_at=? WHERE id=? AND status IN ('approved','revision')",
            changedAt,
            claim.id,
          );
        run(
          `DELETE FROM submission_attachments WHERE submission_id IN (
             SELECT s.id FROM submissions s JOIN claims c ON c.id=s.claim_id WHERE c.user_id=?
           )`,
          target.id,
        );
        run(
          `DELETE FROM reviews WHERE submission_id IN (
             SELECT s.id FROM submissions s JOIN claims c ON c.id=s.claim_id WHERE c.user_id=?
           )`,
          target.id,
        );
        run(
          'DELETE FROM submissions WHERE claim_id IN (SELECT id FROM claims WHERE user_id=?)',
          target.id,
        );
        run('DELETE FROM claims WHERE user_id=?', target.id);
        run(
          'DELETE FROM registration_reviews WHERE user_id=? OR reviewer_id=?',
          target.id,
          target.id,
        );
        run('DELETE FROM notifications WHERE user_id=?', target.id);
        run('DELETE FROM sessions WHERE user_id=?', target.id);
        run('DELETE FROM credentials WHERE user_id=?', target.id);
        run('UPDATE users SET avatar_attachment_id=NULL WHERE id=?', target.id);
        run('DELETE FROM events WHERE user_id=?', target.id);
        if (target.student_id)
          run(
            `DELETE FROM events WHERE task_id IS NULL
             AND action IN ('通过注册申请','退回注册申请','重置成员密码','删除成员账号','调整部门职务')
             AND instr(detail,?)>0`,
            target.student_id,
          );

        run('DELETE FROM assistant_conversations WHERE user_id=?', target.id);

        const removedFiles = [];
        for (const attachment of ownedAttachments) {
          const deleted = run(
            `DELETE FROM attachments WHERE id=?
             AND NOT EXISTS(SELECT 1 FROM task_attachments WHERE attachment_id=?)
             AND NOT EXISTS(SELECT 1 FROM submission_attachments WHERE attachment_id=?)
             AND NOT EXISTS(SELECT 1 FROM work_material_attachments WHERE attachment_id=?)
             AND NOT EXISTS(SELECT 1 FROM users WHERE avatar_attachment_id=?)`,
            attachment.id,
            attachment.id,
            attachment.id,
            attachment.id,
            attachment.id,
          );
          if (Number(deleted.changes)) removedFiles.push(attachment);
        }
        run('UPDATE attachments SET created_by=? WHERE created_by=?', user.id, target.id);
        run('DELETE FROM users WHERE id=?', target.id);
        record(db, null, user.id, '永久删除成员记录', '已清除一个停用成员的账号及个人工作记录');
        return {
          removedFiles,
          reopenedClaims: reopenedClaims.length,
          transferredTasks,
          transferredMaterials,
        };
      });
      await attachmentService.removeFiles(result.removedFiles);
      return {
        ok: true,
        reopenedClaims: result.reopenedClaims,
        transferredTasks: result.transferredTasks,
        transferredMaterials: result.transferredMaterials,
      };
    }
    const accessRoleMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/access-role$/);
    if (accessRoleMatch && method === 'POST') {
      requireMinister(user);
      const b = await body(req),
        target = get('SELECT * FROM users WHERE id=?', accessRoleMatch[1]);
      if (!target || target.access_role === 'minister' || target.id === user.id)
        fail(403, '不能调整部长账号');
      if (target.status === 'deleted') fail(409, '该账号已经删除');
      const accessRole = staffAccessRole(b.accessRole);
      return transaction(db, () => {
        run(
          'UPDATE users SET access_role=?,position=? WHERE id=?',
          accessRole,
          accessRoleLabels[accessRole],
          target.id,
        );
        record(
          db,
          null,
          user.id,
          '调整部门职务',
          `${target.student_id} · ${target.name}：${accessRoleLabels[accessRole]}`,
        );
        return { ok: true, accessRole };
      });
    }
    if (path === '/api/web/password' && method === 'POST') {
      throttle(req, user.id);
      const b = await body(req),
        old = password(b.oldPassword),
        next = password(b.newPassword);
      confirmPassword(next, b.newPasswordConfirm, false);
      const credential = get('SELECT * FROM credentials WHERE user_id=?', user.id);
      if (!credential || !(await checkPassword(old, credential.password_hash)))
        fail(403, '原密码不正确');
      const encoded = await encodePassword(next);
      return transaction(db, () => {
        if (
          get('SELECT password_hash FROM credentials WHERE user_id=?', user.id)?.password_hash !==
          credential.password_hash
        )
          fail(409, '密码已变更，请重新登录');
        run('UPDATE credentials SET password_hash=? WHERE user_id=?', encoded, user.id);
        run('DELETE FROM sessions WHERE user_id=?', user.id);
        record(db, null, user.id, '修改密码', '已撤销其他登录会话');
        return webSession(user, res);
      });
    }
  }
  return { auth, publicRoutes, privateRoutes };
}
