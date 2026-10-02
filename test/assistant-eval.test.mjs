import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retrieveKnowledge } from '../server/assistant-knowledge.mjs';
import { detectAssistantIntents } from '../server/assistant-tools.mjs';
import { collectAssistantContext } from '../server/assistant-tools.mjs';
import { createTaskDomain } from '../server/tasks/domain.mjs';
import { createStatements, openStore, seedDemo } from '../server/store.mjs';
import {
  answerSources,
  cleanAssistantAnswer,
  createAnswerPresentation,
} from '../server/assistant-evidence.mjs';

const knowledgeCases = [
  ['协作台可以做什么？', 'KB-OVERVIEW'],
  ['任务大厅和我的工作有什么区别？', 'KB-OVERVIEW'],
  ['我第一次使用协作台应该从哪里开始？', 'KB-OVERVIEW'],
  ['副部长能审核部长发布的任务吗？', 'KB-ROLES'],
  ['普通干事可以发布任务吗？', 'KB-ROLES'],
  ['部长可以取消成员认领吗？', 'KB-ROLES'],
  ['怎么认领一个岗位？', 'KB-CLAIM'],
  ['岗位名额满了还能认领吗？', 'KB-CLAIM'],
  ['截止后还能新增认领吗？', 'KB-CLAIM'],
  ['提交成果必须填写哪些内容？', 'KB-SUBMISSION'],
  ['成果被退回后怎么重新提交？', 'KB-SUBMISSION'],
  ['历史审核意见会保留吗？', 'KB-SUBMISSION'],
  ['我的历史任务可以查到吗？', 'KB-HISTORY'],
  ['累计工时怎么算？', 'KB-HISTORY'],
  ['我能退出已经认领的岗位吗？', 'KB-WITHDRAWAL'],
  ['撤回任务以后还能恢复吗？', 'KB-WITHDRAWAL'],
  ['退出认领会释放名额吗？', 'KB-WITHDRAWAL'],
  ['附件最多可以上传几个？', 'KB-ATTACHMENTS'],
  ['支持哪些文件格式？', 'KB-ATTACHMENTS'],
  ['提交成果时可以直接粘贴截图吗？', 'KB-ATTACHMENTS'],
  ['可以把文件拖到小宣聊天框吗？', 'KB-ATTACHMENTS'],
  ['小宣能读扫描版 PDF 吗？', 'KB-ATTACHMENTS'],
  ['待审核成果其他干事能看到吗？', 'KB-VISIBILITY'],
  ['退回成果的可见范围是什么？', 'KB-VISIBILITY'],
  ['验收通过的作品谁能看？', 'KB-VISIBILITY'],
  ['工作资料在哪里查看？', 'KB-MATERIALS'],
  ['普通成员可以新增示例资料吗？', 'KB-MATERIALS'],
  ['谁能替换工作资料附件？', 'KB-MATERIALS'],
  ['通知页面会显示什么消息？', 'KB-NOTIFICATIONS'],
  ['未读通知能直接清空吗？', 'KB-NOTIFICATIONS'],
  ['什么时候会有截止提醒？', 'KB-NOTIFICATIONS'],
  ['一次性邀请码用过后会怎样？', 'KB-ACCOUNTS'],
  ['没有邀请码可以申请注册吗？', 'KB-ACCOUNTS'],
  ['部长在哪里审核成员账号？', 'KB-ACCOUNTS'],
  ['在哪里修改昵称和头像？', 'KB-PROFILE'],
  ['修改密码后其他设备会退出吗？', 'KB-PROFILE'],
  ['小宣会向我要密码吗？', 'KB-PROFILE'],
  ['完整备份包含哪些数据？', 'KB-BACKUP'],
  ['谁可以下载ZIP备份？', 'KB-BACKUP'],
  ['恢复SQLite数据库前要做什么？', 'KB-BACKUP'],
];

const taskId = '11111111-1111-4111-8111-111111111111';
const intentCases = [
  ['我有哪些待办？', {}, ['my_work']],
  ['我什么时间干了哪些任务？工时多少？', {}, ['my_history']],
  ['我的历史任务有哪些？', {}, ['my_history']],
  ['去年我有哪些任务？', {}, ['my_history']],
  ['林同学上传了什么成果？', {}, ['member_submissions']],
  ['林同学提交了什么', {}, ['member_submissions']],
  ['张三上传了哪些？', {}, ['member_submissions']],
  ['新成员如何提交成果？', {}, []],
  ['成员怎么上传作品？', {}, []],
  ['怎样审核成员成果？', {}, []],
  ['帮我整理本周工作', {}, ['my_work']],
  ['梳理今天的任务', {}, ['my_work']],
  ['哪些成果等我审核？', {}, ['review_queue']],
  ['有哪些成果待审核', {}, ['review_queue']],
  ['帮我写一篇工作感悟', {}, []],
  ['我的任务快到期了吗？', {}, ['my_work']],
  ['哪些成果被退回了？', {}, ['my_work']],
  ['我有多少条未读通知？', {}, ['notifications']],
  ['最近有什么消息提醒？', {}, ['notifications']],
  ['现在有哪些待审核成果？', {}, ['review_queue']],
  ['谁还没提交成果？', {}, ['review_queue']],
  ['有哪些任务可以认领？', {}, ['available_tasks']],
  ['现在还有空缺岗位吗？', {}, ['available_tasks']],
  ['哪些任务还有剩余名额？', {}, ['available_tasks']],
  ['这个任务什么时候截止？', { taskId }, ['current_task']],
  ['我在当前任务里是什么进度？', { taskId }, ['current_task']],
  ['这个任务还缺几人？', { taskId }, ['current_task']],
  ['这个任务还缺几人？', {}, ['available_tasks']],
  ['1加1为什么等于2？', { taskId }, []],
  ['帮我写一则活动通知', {}, []],
];

test(`小宣知识检索问题集覆盖 ${knowledgeCases.length} 条规则问法`, () => {
  for (const [question, expectedId] of knowledgeCases) {
    const ids = retrieveKnowledge(question).map((article) => article.id);
    assert.ok(ids.includes(expectedId), `${question} -> ${ids.join(', ') || '无结果'}`);
  }
});

test(`小宣意图问题集覆盖 ${intentCases.length} 条状态与通用问法`, () => {
  for (const [question, context, expected] of intentCases) {
    assert.deepEqual(detectAssistantIntents(question, context), expected, question);
  }
});

test('回答只把实际引用的来源标为引用，未引用时如实保留检索参考', () => {
  const candidates = [
    { id: 'KB-ROLES', title: '权限规则' },
    { id: 'KB-BACKUP', title: '备份规则' },
  ];
  assert.deepEqual(answerSources('干事无权审核。[KB-ROLES]', candidates), [
    { ...candidates[0], cited: true },
  ]);
  assert.deepEqual(
    answerSources('请查看协作台。', candidates),
    candidates.map((source) => ({ ...source, cited: false })),
  );
  assert.deepEqual(
    answerSources('错误编号 [KB-UNKNOWN]', candidates),
    candidates.map((source) => ({ ...source, cited: false })),
  );
});

test('内部引用编号不出现在回答中，普通方括号内容保持原样', () => {
  const raw =
    '目前还有岗位。[LIVE-TASK-HALL][KB-CLAIM] 详情见资料。[MATERIAL-CHUNK-27601838-9241-4338-b8b7-7ab802d3e488]\n请保留 [待确认]。';
  assert.equal(cleanAssistantAnswer(raw), '目前还有岗位。 详情见资料。\n请保留 [待确认]。');
  assert.equal(cleanAssistantAnswer('见摘录。[MATERIAL-CHUNK-编号]'), '见摘录。');
  const presentation = createAnswerPresentation();
  const chunks = [
    '目前还有岗位。[LI',
    'VE-TASK-HALL][KB-',
    'CLAIM] 详情见资料。[MATERIAL-CHUNK-27601838-',
    '9241-4338-b8b7-7ab802d3e488]\n请保留 [待确认]。',
  ];
  const streamed = chunks.map((chunk) => presentation.push(chunk)).join('');
  assert.doesNotMatch(streamed, /\[(?:LIVE|KB|MATERIAL)-/);
  assert.match(streamed, /\[待确认\]/);
  assert.equal(presentation.finish(), cleanAssistantAnswer(raw));
  const truncated = createAnswerPresentation();
  assert.equal(truncated.push('还有空缺。[LIVE-'), '还有空缺。');
  assert.equal(truncated.finish(), '还有空缺。');
});

test('流式及最终正文保留双空格、代码缩进和 Markdown 换行', () => {
  const raw = '第一段  有  双空格\n```js\n\t  run();\n```\n末段  \n下一行';
  const presentation = createAnswerPresentation();
  const streamed = [...raw].map((char) => presentation.push(char)).join('');
  assert.equal(streamed, raw);
  assert.equal(presentation.finish(), streamed);
  assert.equal(cleanAssistantAnswer(raw), raw);
});

test('当前任务实时查询与任务页面的状态、逾期标志一致', (t) => {
  const db = openStore(':memory:');
  seedDemo(db);
  t.after(() => db.close());
  const database = { db, ...createStatements(db) };
  const domain = createTaskDomain(database);
  const user = database.get("SELECT * FROM users WHERE id='minister'");
  const task = database.get("SELECT * FROM tasks WHERE status='active' LIMIT 1");
  database.run(
    'DELETE FROM claims WHERE slot_id IN (SELECT id FROM slots WHERE task_id=?)',
    task.id,
  );
  const compare = () => {
    const expected = domain.taskSummaries(user, [task.id])[0];
    const actual = collectAssistantContext(database, user, '这个任务的进度如何？', {
      taskId: task.id,
    }).data.currentTask;
    assert.deepEqual(
      { status: actual.status, overdue: actual.overdue },
      { status: expected.status, overdue: expected.overdue },
    );
    return actual;
  };
  database.run('UPDATE tasks SET deadline=? WHERE id=?', '2020-01-01T00:00:00Z', task.id);
  assert.equal(compare().status, '待认领');
  assert.equal(compare().overdue, true);
  database.run("UPDATE tasks SET status='withdrawn' WHERE id=?", task.id);
  assert.equal(compare().status, '已撤回');
  assert.equal(compare().overdue, false);
  database.run(
    "UPDATE tasks SET status='active',deadline=? WHERE id=?",
    '2099-01-01T00:00:00Z',
    task.id,
  );
  const slots = database.all('SELECT * FROM slots WHERE task_id=? AND deleted_at IS NULL', task.id);
  for (const slot of slots) {
    database.run('UPDATE slots SET capacity=1 WHERE id=?', slot.id);
    database.run(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      crypto.randomUUID(),
      slot.id,
      'member-b',
      'submitted',
      new Date().toISOString(),
      new Date().toISOString(),
    );
  }
  assert.equal(compare().status, '待审核');
  database.run("UPDATE claims SET status='active'");
  assert.equal(compare().status, '进行中');
  database.run("UPDATE claims SET status='approved'");
  assert.equal(compare().status, '已完成');
});
