import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { memberSubmissionHistory, myTaskHistory } from '../server/assistant-history.mjs';
import { collectAssistantContext, executeAssistantToolCall } from '../server/assistant-tools.mjs';
import { createStatements, openStore, seedDemo } from '../server/store.mjs';

function fixture() {
  const db = openStore(':memory:');
  seedDemo(db);
  const sql = createStatements(db);
  const timestamp = '2026-09-01T12:00:00.000Z';
  sql.run(
    `INSERT INTO users
      (id,name,role,created_at,student_id,nickname,position,status,access_role)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    'member-c',
    '王同学',
    'member',
    timestamp,
    'DM00000004',
    '王同学',
    '干事',
    'approved',
    'staff',
  );
  const task = (title, owner) => {
    const taskId = randomUUID();
    const slotId = randomUUID();
    sql.run(
      `INSERT INTO tasks (id,title,description,deadline,reference,created_by,created_at,status)
       VALUES (?,?,?,?,?,?,?,'active')`,
      taskId,
      title,
      '',
      '2026-10-01T00:00:00.000Z',
      '',
      owner,
      timestamp,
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
  };
  const submission = (slotId, status, note, hours, decision = null) => {
    const claimId = randomUUID();
    const submissionId = randomUUID();
    sql.run(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      claimId,
      slotId,
      'member-b',
      status,
      timestamp,
      timestamp,
    );
    sql.run(
      `INSERT INTO submissions (id,claim_id,version,note,link,hours,created_at)
       VALUES (?,?,?,?,?,?,?)`,
      submissionId,
      claimId,
      1,
      note,
      '',
      hours,
      '2026-09-02T12:00:00.000Z',
    );
    if (decision)
      sql.run(
        'INSERT INTO reviews (id,submission_id,user_id,decision,note,created_at) VALUES (?,?,?,?,?,?)',
        randomUUID(),
        submissionId,
        'minister',
        decision,
        '',
        '2026-09-03T12:00:00.000Z',
      );
    const attachmentId = randomUUID();
    sql.run(
      `INSERT INTO attachments
        (id,stored_name,original_name,mime,size,sha256,created_at,created_by)
       VALUES (?,?,?,?,?,?,?,?)`,
      attachmentId,
      attachmentId,
      `${note}.pdf`,
      'application/pdf',
      42,
      'f'.repeat(64),
      timestamp,
      'member-b',
    );
    sql.run(
      'INSERT INTO submission_attachments (submission_id,attachment_id,position) VALUES (?,?,?)',
      submissionId,
      attachmentId,
      0,
    );
  };
  const publicTask = task('公开任务', 'minister');
  const privateTask = task('部长管理的待审核任务', 'minister');
  const viceTask = task('副部长管理的待审核任务', 'member-a');
  submission(publicTask.slotId, 'approved', '公开成果', 2.5, 'approved');
  submission(privateTask.slotId, 'submitted', '部长可见成果', 9);
  submission(viceTask.slotId, 'submitted', '副部长可见成果', 4);
  const users = Object.fromEntries(
    ['minister', 'member-a', 'member-b', 'member-c'].map((id) => [
      id,
      sql.get('SELECT * FROM users WHERE id=?', id),
    ]),
  );
  return { db, sql, users, publicTask, privateTask, viceTask };
}

test('历史任务按本人账号查询，并只累计最新已验收实际工时', () => {
  const f = fixture();
  try {
    const history = myTaskHistory(f.sql, f.users['member-b']);
    assert.equal(history.totalClaims, 3);
    assert.equal(history.approvedClaims, 1);
    assert.equal(history.approvedHours, 2.5);
    assert.equal(history.records[0].joinedAt, '2026-09-01T12:00:00.000Z');
    assert.equal(history.records.filter((record) => record.actualHoursVerified).length, 1);
    assert.equal(myTaskHistory(f.sql, f.users['member-b'], '2026年9月').approvedHours, 2.5);
    assert.equal(myTaskHistory(f.sql, f.users['member-b'], '2025年').totalClaims, 0);
    assert.equal(myTaskHistory(f.sql, f.users['member-c']).totalClaims, 0);
    const context = collectAssistantContext(
      f.sql,
      f.users['member-b'],
      '我什么时间干了哪些任务？工时多少？',
    );
    assert.ok(context.sources.some((source) => source.id === 'LIVE-MY-HISTORY'));
    assert.match(context.liveContext, /公开任务/);
    assert.match(context.liveContext, /2\.5/);
    assert.equal(
      executeAssistantToolCall(
        f.sql,
        f.users['member-b'],
        'query_my_history',
        {},
        {},
        '2025年我做过哪些任务？',
      ).data.totalClaims,
      0,
    );
  } finally {
    f.db.close();
  }
});

test('成员成果只含当前账号有权查看的提交和附件', () => {
  const f = fixture();
  try {
    const question = '陈同学上传了什么成果？';
    const publicView = memberSubmissionHistory(f.sql, f.users['member-c'], question);
    assert.equal(publicView.totalVisible, 1);
    assert.deepEqual(
      publicView.records.map((record) => record.note),
      ['公开成果'],
    );
    assert.deepEqual(publicView.records[0].attachments, ['公开成果.pdf']);
    const viceView = memberSubmissionHistory(f.sql, f.users['member-a'], question);
    assert.equal(viceView.totalVisible, 2);
    assert.ok(viceView.records.some((record) => record.note === '副部长可见成果'));
    assert.ok(!viceView.records.some((record) => record.note === '部长可见成果'));
    assert.equal(memberSubmissionHistory(f.sql, f.users.minister, question).totalVisible, 3);
    assert.equal(memberSubmissionHistory(f.sql, f.users['member-b'], question).totalVisible, 3);
    assert.equal(
      memberSubmissionHistory(f.sql, f.users['member-c'], '不存在同学上传了什么成果？').status,
      'name_needed',
    );
    assert.equal(
      memberSubmissionHistory(f.sql, f.users['member-c'], '林同学和陈同学上传了什么成果？').status,
      'ambiguous',
    );
    const context = collectAssistantContext(f.sql, f.users['member-c'], question);
    assert.match(context.liveContext, /公开成果/);
    assert.doesNotMatch(context.liveContext, /部长可见成果|副部长可见成果/);
    assert.equal(
      executeAssistantToolCall(
        f.sql,
        f.users['member-c'],
        'query_member_submissions',
        { memberName: '陈同学' },
        {},
        question,
      ).data.totalVisible,
      1,
    );
    assert.equal(
      executeAssistantToolCall(
        f.sql,
        f.users['member-c'],
        'query_member_submissions',
        { memberName: '林同学' },
        {},
        question,
      ),
      null,
    );
  } finally {
    f.db.close();
  }
});
