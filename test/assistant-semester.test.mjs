import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { currentSemester, semesterRange } from '../web/semester.js';
import {
  mySemesterReport,
  semesterModelContext,
  semesterReportText,
} from '../server/assistant-semester.mjs';
import { collectAssistantContext, detectAssistantIntents } from '../server/assistant-tools.mjs';
import { createApp } from '../server/app.mjs';
import { openStore, seedDemo, createStatements } from '../server/store.mjs';

test('学期按北京时间2月和8月交界，1月归前一年秋季，支持闰年', () => {
  for (const [date, expected] of [
    ['2026-01-31T15:59:59.999Z', '2025-autumn'],
    ['2026-01-31T16:00:00.000Z', '2026-spring'],
    ['2026-07-31T15:59:59.999Z', '2026-spring'],
    ['2026-07-31T16:00:00.000Z', '2026-autumn'],
    ['2027-01-15T12:00:00.000Z', '2026-autumn'],
    ['2028-02-29T00:00:00.000Z', '2028-spring'],
  ])
    assert.equal(currentSemester(new Date(date)).semester, expected);
  assert.equal(semesterRange('2026-autumn').end, '2027-01-31T16:00:00.000Z');
  assert.throws(() => semesterRange('2026-summer'), RangeError);
});

function fixture(db = openStore(':memory:')) {
  seedDemo(db);
  const sql = createStatements(db);
  const own = sql.get('SELECT * FROM users WHERE id=?', 'member-b');
  function task(title, actor = 'minister', date = '2026-08-01T01:00:00.000Z') {
    const taskId = randomUUID(),
      slotId = randomUUID();
    sql.run(
      'INSERT INTO tasks (id,title,description,deadline,reference,created_by,original_creator_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
      taskId,
      title,
      '真实工作要求',
      '2026-07-01T00:00:00.000Z',
      '',
      actor,
      actor,
      date,
    );
    sql.run(
      'INSERT INTO slots (id,task_id,name,capacity,hours) VALUES (?,?,?,?,?)',
      slotId,
      taskId,
      '文案',
      1,
      3,
    );
    return { taskId, slotId };
  }
  function claim(slotId, actor = 'member-b', date = '2026-08-02T00:00:00.000Z', status = 'active') {
    const claimId = randomUUID();
    sql.run(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      claimId,
      slotId,
      actor,
      status,
      date,
      date,
    );
    return claimId;
  }
  function submission(
    claimId,
    version,
    hours,
    date,
    decision,
    reviewedAt,
    note = '本人完成的新闻稿',
  ) {
    const subId = randomUUID();
    sql.run(
      'INSERT INTO submissions (id,claim_id,version,note,link,hours,created_at) VALUES (?,?,?,?,?,?,?)',
      subId,
      claimId,
      version,
      note,
      '',
      hours,
      date,
    );
    if (decision)
      sql.run(
        'INSERT INTO reviews (id,submission_id,user_id,decision,note,created_at) VALUES (?,?,?,?,?,?)',
        randomUUID(),
        subId,
        'minister',
        decision,
        '',
        reviewedAt,
      );
    return subId;
  }
  return { db, sql, own, task, claim, submission };
}

test('学期汇总覆盖40条以上记录、跨学期早期版本、已删除岗位，并按最新累计工时去重', (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const main = f.task('跨学期新闻稿');
  const claim = f.claim(main.slotId, 'member-b', '2026-07-15T00:00:00.000Z', 'approved');
  f.submission(claim, 1, 2, '2026-08-02T00:00:00.000Z', 'revision', '2026-08-03T00:00:00.000Z');
  f.submission(claim, 2, 5, '2026-09-02T00:00:00.000Z', 'approved', '2026-09-03T00:00:00.000Z');
  const pending = f.task('尚未验收');
  const pendingClaim = f.claim(pending.slotId, 'member-b', undefined, 'submitted');
  f.submission(pendingClaim, 1, 4, '2026-09-05T00:00:00.000Z');
  const deleted = f.task('已退出的旧岗位');
  f.claim(deleted.slotId, 'member-b', undefined, 'withdrawn');
  f.sql.run('UPDATE slots SET deleted_at=? WHERE id=?', '2026-09-07T00:00:00.000Z', deleted.slotId);
  for (let i = 0; i < 45; i++) f.claim(f.task('参与事项-' + i).slotId);
  const other = f.task('他人私密任务');
  f.submission(
    f.claim(other.slotId, 'member-a'),
    1,
    99,
    '2026-09-01T00:00:00.000Z',
    null,
    null,
    'OTHER-PRIVATE-CONTENT',
  );
  const carry = f.task('跨学期暂未操作');
  f.claim(carry.slotId, 'member-b', '2026-07-15T00:00:00.000Z');
  const report = mySemesterReport(f.sql, f.own, { date: new Date('2026-10-17T00:00:00.000Z') });
  assert.equal(report.metrics.claims, 48);
  assert.equal(report.metrics.tasks, 48);
  assert.equal(report.metrics.submissions, 3);
  assert.equal(report.metrics.approvedClaims, 1);
  assert.equal(report.metrics.approvedCumulativeHours, 5);
  assert.equal(report.metrics.unverifiedCumulativeHours, 4);
  assert.equal(report.carryOver.length, 1);
  assert.ok(report.tasks.some((row) => row.taskId === deleted.taskId && row.claims[0].slotDeleted));
  assert.ok(!JSON.stringify(report).includes('OTHER-PRIVATE'));
  assert.ok(!JSON.stringify(report).includes('他人私密任务'));
  assert.match(report.scope, /不按任务截止时间/);
});

test('仅本期实际记录进入总结，未来记录和前期活动不混入，原发布者交接后仍被正确归属', (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const own = f.task('本人发布后已交接', 'member-b');
  f.sql.run('UPDATE tasks SET created_by=? WHERE id=?', 'minister', own.taskId);
  const event = (action, date, taskId = null, detail = '') =>
    f.sql.run(
      'INSERT INTO events VALUES (?,?,?,?,?,?)',
      randomUUID(),
      taskId,
      'member-b',
      action,
      detail,
      date,
    );
  event('新增工作资料', '2026-07-31T15:59:59.999Z', null, '不属于本期');
  event('新增工作资料', '2026-07-31T16:00:00.000Z', null, '摄影规范');
  event('修改任务', '2026-08-10T00:00:00.000Z', own.taskId);
  event('提交成果', '2027-01-31T16:00:00.000Z', own.taskId);
  event('修改密码', '2026-09-01T00:00:00.000Z', null, 'PRIVATE-SECURITY');
  event('接收部长职务', '2026-09-02T00:00:00.000Z', null, 'PRIVATE-PERSON-DETAIL');
  const report = mySemesterReport(f.sql, f.own, { date: new Date('2027-01-20T00:00:00.000Z') });
  assert.equal(report.semester, '2026-autumn');
  assert.equal(report.metrics.publishedTasks, 1);
  assert.deepEqual(report.activity.map((row) => row.action).sort(), [
    '修改任务',
    '接收部长职务',
    '新增工作资料',
  ]);
  assert.equal(report.materialActivity[0].title, '摄影规范');
  assert.ok(!JSON.stringify(report).includes('PRIVATE-SECURITY'));
  assert.ok(!JSON.stringify(report).includes('PRIVATE-PERSON-DETAIL'));
  assert.ok(!JSON.stringify(report).includes('不属于本期'));
});

test('大规模事项保持完整统计，模型上下文有界且明确标记省略，下载记录保留全部事项', (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const report = mySemesterReport(f.sql, f.own, { date: new Date('2026-10-17T00:00:00.000Z') });
  report.tasks = Array.from({ length: 300 }, (_, i) => ({
    taskId: String(i),
    title: '全部事项-' + i,
    claims: [{ note: '真实说明'.repeat(1000), link: '' }],
    activity: [],
  }));
  report.metrics.tasks = 300;
  const context = semesterModelContext(report);
  assert.equal(context.metrics.tasks, 300);
  assert.ok(context.coverage.omittedTasks > 0);
  assert.ok(JSON.stringify(context).length < 32000);
  assert.match(semesterReportText(report), /全部事项-299/);
  assert.deepEqual(detectAssistantIntents('总结我本学期做过的所有事情', { taskId: randomUUID() }), [
    'my_semester',
  ]);
  const live = collectAssistantContext(f.sql, f.own, '一键总结我本学期的工作');
  assert.ok(live.data.mySemester);
  assert.equal(live.sources[0].id, 'LIVE-MY-SEMESTER');
});

test('个人学期导出无需部长权限且不能切换到其他账号；小宣使用确定性本人数据并尊重关闭实时数据的偏好', async (t) => {
  const prompts = [];
  const app = createApp({
    demo: true,
    database: ':memory:',
    llmApiKey: 'local-semester-fixture-key',
    llmFetch: async (_, options) => {
      prompts.push(JSON.parse(options.body));
      return Response.json({
        choices: [{ message: { content: '依据本学期记录完成总结。[LIVE-MY-SEMESTER]' } }],
      });
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (path, data, cookie = '') =>
    fetch(base + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  assert.equal((await call('/api/reports/my-semester')).status, 401);
  const login = await call('/api/web/demo', { account: 'member-b' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const download = await call('/api/reports/my-semester?userId=minister', undefined, cookie);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /my-work-/);
  assert.match(await download.text(), /我的工作记录/);
  assert.equal(
    (await call('/api/reports/my-semester?semester=bad', undefined, cookie)).status,
    400,
  );
  const result = await call(
    '/api/assistant/chat',
    { question: '请一键总结我本学期做过的所有事情' },
    cookie,
  );
  assert.equal(result.status, 200);
  assert.equal((await result.json()).sources[0].id, 'LIVE-MY-SEMESTER');
  assert.match(prompts[0].messages[0].content, /mySemester/);
  assert.match(prompts[0].messages[0].content, /不得编造线下经历/);
  app.db
    .prepare(
      "INSERT INTO assistant_preferences (user_id,share_live_data,updated_at) VALUES ('member-b',0,?) ON CONFLICT(user_id) DO UPDATE SET share_live_data=0",
    )
    .run(new Date().toISOString());
  await call('/api/assistant/chat', { question: '请总结我本学期的工作' }, cookie);
  assert.ok(!prompts.at(-1).messages[0].content.includes('"mySemester"'));
});
