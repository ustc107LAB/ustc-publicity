import { randomUUID } from 'node:crypto';
import { nativeContext } from './context.mjs';
import { withSuspendedProvider } from './provider-io.mjs';

const fail = (status, message) => {
  throw Object.assign(Error(message), { status });
};
const check = (result) => {
  if (result.error) fail(503, '平台模型响应邮箱暂不可用');
  return result.data;
};
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });

// Platform REST hiccups are transient; one failed read must not discard an
// answer that is already streaming.
async function readReliably(query, { signal, attempts = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const result = await query();
    if (!result.error) return result.data;
    if (attempt >= attempts - 1) fail(503, '平台模型响应邮箱暂不可用');
    await sleep(300 * (attempt + 1), signal);
  }
}

// Responses may reach a different Function instance. Only platform records,
// never an isolate Map, connect the authenticated callbacks to their reader.
export function createBrowserRelay() {
  const context = nativeContext();
  const heads = () => context.supabase.from('publicity_native_relays');
  const events = () => context.supabase.from('publicity_native_relay_events');
  async function head(requestId, userId, signal) {
    const row = await readReliably(() => heads().select('*').eq('id', requestId).maybeSingle(), {
      signal,
    });
    if (!row || row.user_id !== userId || Date.parse(row.expires_at) <= Date.now())
      fail(404, '本机请求已结束或不存在');
    return row;
  }
  // A retried delivery can follow a write that landed without its acknowledgement.
  async function matchesApplied(requestId, row, input) {
    if (input.sequence !== row.sequence - 1) return false;
    // A failed delivery is a terminal head-only update and never stores a chunk
    // event, so it must not require an empty row that an earlier chunk attempt
    // for the same sequence may already have filled with real data.
    if (input.failed === true) return Boolean(row.error);
    const data = input.chunk || '';
    const existing = await readReliably(() =>
      events()
        .select('data')
        .eq('id', requestId + ':' + input.sequence)
        .maybeSingle(),
    );
    if (!existing || existing.data !== data) return false;
    if (input.done === true && !row.done) return false;
    if (input.status !== undefined)
      return row.status === input.status && row.content_type === input.contentType;
    return true;
  }
  async function receive(userId, requestId, input) {
    const row = await head(requestId, userId);
    if (input.sequence !== row.sequence) {
      if (await matchesApplied(requestId, row, input)) return { ok: true };
      fail(409, '本机响应顺序有误');
    }
    if (row.done || row.error) fail(404, '本机请求已结束或不存在');
    const failed = input.failed === true;
    let error = null;
    if (failed)
      error =
        input.reason === 'image'
          ? '本机图片附件无法读取，请重新添加附件后发送'
          : input.reason === 'too-large'
            ? '本机模型响应超过大小限制'
            : '本机直连失败，请确认校园网连接及模型接口的浏览器跨域设置；不会改用服务器请求';
    if (!row.started && !error) {
      if (
        !Number.isInteger(input.status) ||
        input.status < 200 ||
        input.status > 599 ||
        [204, 205, 304].includes(input.status)
      )
        fail(400, '模型响应状态无效');
      if (!['application/json', 'text/event-stream', 'text/plain'].includes(input.contentType))
        fail(400, '模型响应类型无效');
    } else if (row.started && (input.status !== undefined || input.contentType !== undefined))
      fail(400, '不能重复发送响应头');
    if (
      input.chunk !== undefined &&
      (typeof input.chunk !== 'string' || input.chunk.length > 16384)
    )
      fail(413, '模型响应片段过大');
    const bytes = row.bytes + Buffer.byteLength(input.chunk || '', 'utf8');
    if (bytes > 2 * 1024 * 1024) error = '本机模型响应超过大小限制';
    if (!failed) {
      const eventId = requestId + ':' + row.sequence;
      const data = error ? '' : input.chunk || '';
      const inserted = await events().insert({
        id: eventId,
        relay_id: requestId,
        sequence: row.sequence,
        data,
        created_at: new Date().toISOString(),
      });
      if (inserted.error?.code === '23505') {
        // The fragment was already stored by an attempt whose acknowledgement
        // was lost; only the head update below is still missing.
        const existing = await readReliably(() =>
          events().select('data').eq('id', eventId).maybeSingle(),
        );
        if (!existing || existing.data !== data) fail(409, '本机响应顺序有误');
      } else check(inserted);
    }
    const changes = {
      sequence: row.sequence + 1,
      bytes,
      started: failed ? row.started : true,
      status: row.status || input.status || 502,
      content_type: row.content_type || input.contentType || 'text/plain',
      done: input.done === true || Boolean(error),
      error,
    };
    let savedResult = await heads()
      .update(changes)
      .eq('id', requestId)
      .eq('sequence', row.sequence)
      .select('*')
      .maybeSingle();
    if (savedResult.error) {
      await sleep(250);
      savedResult = await heads()
        .update(changes)
        .eq('id', requestId)
        .eq('sequence', row.sequence)
        .select('*')
        .maybeSingle();
    }
    if (savedResult.error || !savedResult.data) {
      // The conditional head update may have landed before its response was
      // lost; if the head now reflects this sequence, the fragment is saved.
      const current = await head(requestId, userId).catch(() => null);
      if (current && current.sequence === row.sequence + 1) return { ok: true };
      if (savedResult.error) fail(503, '平台模型响应邮箱暂不可用');
      fail(409, '本机响应顺序有误');
    }
    if (bytes > 2 * 1024 * 1024) fail(413, error);
    return { ok: true };
  }
  async function image(userId, requestId, index) {
    const row = await head(requestId, userId);
    const metadata = row.images[index];
    if (!metadata) fail(404, '本机图片请求已结束或不存在');
    const bytes = Buffer.concat(
      await Promise.all(metadata.chunks.map((chunk) => context.blobs.get(chunk))),
    );
    return { bytes, mime: metadata.mime };
  }
  async function request({ userId, payload, images = [], signal, emit }) {
    signal.throwIfAborted();
    const requestId = randomUUID(),
      storedImages = [];
    for (const image of images) {
      const chunks = [];
      for (let offset = 0; offset < image.bytes.length; offset += context.blobs.chunkBytes)
        chunks.push(
          await context.blobs.put(image.bytes.subarray(offset, offset + context.blobs.chunkBytes)),
        );
      storedImages.push({ mime: image.mime, chunks });
    }
    check(
      await heads().insert({
        id: requestId,
        user_id: userId,
        sequence: 0,
        bytes: 0,
        started: false,
        done: false,
        error: null,
        status: null,
        content_type: null,
        images: storedImages,
        expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
      }),
    );
    const cleanup = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // Events first: a head deleted before its events would hide those
          // orphan rows from garbage collection until they expire unvisited.
          check(await events().delete().eq('relay_id', requestId));
          check(await heads().delete().eq('id', requestId));
          return;
        } catch (error) {
          if (attempt === 2) {
            // Leftover rows expire on their own; a finished answer must not
            // become an error because temporary row cleanup failed.
            console.error('Relay cleanup deferred:', error?.message || error);
            return;
          }
          await sleep(300 * (attempt + 1)).catch(() => {});
        }
      }
    };
    try {
      await emit({ type: 'browser-provider-request', requestId, payload });
      return await withSuspendedProvider(async () => {
        let row;
        while (true) {
          signal.throwIfAborted();
          row = await head(requestId, userId, signal);
          if (row.error) fail(502, row.error);
          if (row.started) break;
          await sleep(400, signal);
        }
        let sequence = 0,
          ended = false;
        const queue = [];
        const stream = new ReadableStream(
          {
            async pull(controller) {
              try {
                while (true) {
                  signal.throwIfAborted();
                  if (queue.length) {
                    controller.enqueue(Buffer.from(queue.shift(), 'utf8'));
                    return;
                  }
                  const current = await head(requestId, userId, signal);
                  if (current.error) fail(502, current.error);
                  if (sequence < current.sequence) {
                    // Fetch every pending fragment in one query instead of
                    // re-reading the head and one event per browser relay post.
                    const rows = await readReliably(
                      () =>
                        events()
                          .select('*')
                          .eq('relay_id', requestId)
                          .gte('sequence', sequence)
                          .order('sequence')
                          .range(0, 499),
                      { signal },
                    );
                    if (!rows.length) fail(503, '模型响应片段不完整');
                    for (const row of rows) {
                      if (row.sequence !== sequence) fail(503, '模型响应片段不完整');
                      sequence++;
                      if (row.data) queue.push(row.data);
                    }
                    continue;
                  }
                  if (current.done) {
                    ended = true;
                    await cleanup();
                    controller.close();
                    return;
                  }
                  await sleep(600, signal);
                }
              } catch (error) {
                ended = true;
                await cleanup();
                controller.error(error);
              }
            },
            async cancel() {
              if (!ended) {
                ended = true;
                await cleanup();
              }
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, {
          status: row.status,
          headers: { 'content-type': row.content_type },
        });
      });
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  return { request, receive, image };
}
