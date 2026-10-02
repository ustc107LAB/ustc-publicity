import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiStream } from '../web/api.js';

test('流式 API 的协议、回调和网络异常均取消读取并释放锁，保留原错误', async (t) => {
  const cases = [
    { line: '{broken\n', error: /回答传输异常/ },
    { line: '{"type":"error","error":"模型暂时不可用"}\n', error: /模型暂时不可用/ },
    {
      line: '{"type":"delta","text":"正文"}\n',
      callback: () => {
        throw Error('渲染失败');
      },
      error: /渲染失败/,
    },
  ];
  for (const scenario of cases) {
    let cancelled = 0;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(scenario.line));
      },
      cancel() {
        cancelled += 1;
        throw Error('清理失败不能覆盖原错误');
      },
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(body));
    await assert.rejects(apiStream('/test', {}, scenario.callback), scenario.error);
    assert.equal(cancelled, 1);
    assert.equal(body.locked, false);
    t.mock.restoreAll();
  }
  const broken = new ReadableStream({
    start(controller) {
      controller.error(Error('连接中断'));
    },
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(broken));
  await assert.rejects(apiStream('/test', {}), /连接中断/);
  assert.equal(broken.locked, false);
});

test('流式 API 完整和缺少 done 的 EOF 都释放锁，正确处理跨片中文', async (t) => {
  for (const complete of [true, false]) {
    const events = [
      { type: 'delta', text: '中文正文' },
      ...(complete ? [{ type: 'done', answer: '中文正文' }] : []),
    ];
    const bytes = new TextEncoder().encode(events.map(JSON.stringify).join('\n'));
    const body = new ReadableStream({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 2)
          controller.enqueue(bytes.slice(index, index + 2));
        controller.close();
      },
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(body));
    const received = [];
    const result = apiStream('/test', {}, (event) => received.push(event));
    if (complete) assert.equal((await result).answer, '中文正文');
    else await assert.rejects(result, /回答未完整传输/);
    assert.deepEqual(received, events);
    assert.equal(body.locked, false);
    t.mock.restoreAll();
  }
});
