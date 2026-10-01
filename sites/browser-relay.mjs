import { context } from './context.mjs';
import { fail } from '../server/validation.mjs';
import { randomUUID } from 'node:crypto';

// A relay must cross Worker isolates. D1 owns ordering/status; R2 owns the
// temporary image bytes. No API key is persisted by this transport.
export function createBrowserRelay() {
  const binding = () => context().env.DB;
  const query = (sql, ...args) =>
    binding()
      .prepare(sql)
      .bind(...args);
  async function image(userId, requestId, index) {
    const job = await query(
      'SELECT user_id,expires FROM sites_relays WHERE id=?',
      requestId,
    ).first();
    if (!job || job.user_id !== userId || job.expires < Date.now())
      fail(404, '本机图片请求已结束或不存在');
    const object = await context().env.BUCKET.get(`relay/${requestId}/${index}`);
    if (!object) fail(404, '本机图片请求已结束或不存在');
    return {
      bytes: Buffer.from(await object.arrayBuffer()),
      mime: object.httpMetadata?.contentType || 'image/jpeg',
    };
  }
  async function receive(userId, requestId, input) {
    const job = await query('SELECT * FROM sites_relays WHERE id=?', requestId).first();
    if (!job || job.user_id !== userId || job.expires < Date.now() || job.done)
      fail(404, '本机请求已结束或不存在');
    if (input.sequence !== job.sequence) fail(409, '本机响应顺序有误');
    if (
      !job.sequence &&
      !input.failed &&
      (!Number.isInteger(input.status) ||
        input.status < 200 ||
        input.status > 599 ||
        [204, 205, 304].includes(input.status) ||
        !['application/json', 'text/event-stream', 'text/plain'].includes(input.contentType))
    )
      fail(400, '模型响应头无效');
    if (job.sequence && (input.status !== undefined || input.contentType !== undefined))
      fail(400, '不能重复发送响应头');
    if (
      input.chunk !== undefined &&
      (typeof input.chunk !== 'string' || input.chunk.length > 16384)
    )
      fail(413, '模型响应片段过大');
    const bytes = Buffer.byteLength(input.chunk || '');
    if (job.bytes + bytes > 2 * 1024 * 1024) fail(413, '本机模型响应超过大小限制');
    try {
      await binding().batch([
        query(
          'INSERT INTO sites_relay_chunks (relay_id,sequence,content) VALUES (?,?,?)',
          requestId,
          job.sequence,
          input.chunk || '',
        ),
        query(
          'UPDATE sites_relays SET sequence=sequence+1,bytes=bytes+?,status=COALESCE(status,?),content_type=COALESCE(content_type,?),done=?,error=? WHERE id=? AND sequence=?',
          bytes,
          input.status ?? null,
          input.contentType ?? null,
          Number(input.done === true || input.failed === true),
          input.failed ? '本机直连失败，请确认校园网连接及模型接口的浏览器跨域设置' : '',
          requestId,
          job.sequence,
        ),
      ]);
    } catch (error) {
      if (/UNIQUE/.test(error.message)) fail(409, '本机响应顺序有误');
      throw error;
    }
    return { ok: true };
  }
  async function request({ userId, payload, images = [], signal, emit }) {
    const requestId = randomUUID();
    const bucket = context().env.BUCKET;
    const db = binding();
    const expires = Date.now() + 100000;
    await query(
      'INSERT INTO sites_relays (id,user_id,sequence,bytes,expires,done,error) VALUES (?,?,0,0,?,0,?)',
      requestId,
      userId,
      expires,
      '',
    ).run();
    for (const [index, value] of images.entries())
      await bucket.put(`relay/${requestId}/${index}`, value.bytes, {
        httpMetadata: { contentType: value.mime },
      });
    const cleanup = async () => {
      await db.prepare('DELETE FROM sites_relays WHERE id=?').bind(requestId).run();
      if (images.length)
        await bucket.delete(images.map((_value, index) => `relay/${requestId}/${index}`));
    };
    const read = () => db.prepare('SELECT * FROM sites_relays WHERE id=?').bind(requestId).first();
    const check = (job) => {
      signal.throwIfAborted();
      if (!job || Date.now() > expires) fail(504, '本机模型响应超时');
      if (job.error) fail(502, job.error);
    };
    try {
      emit({ type: 'browser-provider-request', requestId, payload });
      let job;
      do {
        job = await read();
        check(job);
        if (!job.status) await new Promise((resolve) => setTimeout(resolve, 150));
      } while (!job.status);
      let sequence = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            while (true) {
              const job = await read();
              check(job);
              const chunks = (
                await db
                  .prepare(
                    'SELECT sequence,content FROM sites_relay_chunks WHERE relay_id=? AND sequence>=? ORDER BY sequence LIMIT 64',
                  )
                  .bind(requestId, sequence)
                  .all()
              ).results;
              for (const chunk of chunks) {
                sequence = chunk.sequence + 1;
                if (chunk.content) controller.enqueue(new TextEncoder().encode(chunk.content));
              }
              if (job.done && sequence >= job.sequence) {
                controller.close();
                await cleanup();
                return;
              }
              if (chunks.length) return;
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
          } catch (error) {
            controller.error(error);
            await cleanup();
          }
        },
        async cancel() {
          await cleanup();
        },
      });
      return new Response(stream, {
        status: job.status,
        headers: { 'Content-Type': job.content_type },
      });
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  return { request, receive, image };
}
