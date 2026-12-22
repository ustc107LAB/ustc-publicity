import { randomUUID } from 'node:crypto';
import { fail } from './validation.mjs';

// Only relays responses for an authenticated user's active request. No provider URL or key
// is accepted here, and this transport never opens an outbound model connection.
function relayReceipt(input) {
  return JSON.stringify([
    input.sequence,
    input.status,
    input.contentType,
    input.chunk,
    input.done === true,
    input.failed === true,
    input.reason,
  ]);
}
export function createBrowserRelay() {
  const pending = new Map();
  function request({ userId, payload, images = [], signal, emit }) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const requestId = randomUUID();
      let streamController;
      const stream = new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      });
      const cleanup = () => {
        pending.delete(requestId);
        signal.removeEventListener('abort', abort);
      };
      const stop = (error) => {
        cleanup();
        streamController.error(error);
        reject(error);
      };
      const abort = () => stop(new DOMException('Aborted', 'AbortError'));
      pending.set(requestId, {
        userId,
        images,
        sequence: 0,
        bytes: 0,
        started: false,
        lastReceipt: null,
        resolve,
        stream,
        streamController,
        cleanup,
        stop,
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        Promise.resolve(emit({ type: 'browser-provider-request', requestId, payload })).catch(stop);
      } catch (error) {
        stop(error);
      }
    });
  }
  function image(userId, requestId, index) {
    const item = pending.get(requestId);
    const selected = item?.userId === userId ? item.images[index] : null;
    if (!selected) fail(404, '本机图片请求已结束或不存在');
    return selected;
  }
  function receive(userId, requestId, input) {
    const item = pending.get(requestId);
    if (!item || item.userId !== userId) fail(404, '本机请求已结束或不存在');
    if (input.sequence !== item.sequence) {
      // A retried delivery can repeat a fragment whose acknowledgement was lost.
      if (input.sequence === item.sequence - 1 && item.lastReceipt === relayReceipt(input))
        return { ok: true };
      fail(409, '本机响应顺序有误');
    }
    if (input.failed === true) {
      item.stop(
        Object.assign(
          Error(
            input.reason === 'image'
              ? '本机图片附件无法读取，请重新添加附件后发送'
              : '本机直连失败，请确认校园网连接及模型接口的浏览器跨域设置；不会改用服务器请求',
          ),
          { status: 502 },
        ),
      );
      return { ok: true };
    }
    if (!item.started) {
      if (
        !Number.isInteger(input.status) ||
        input.status < 200 ||
        input.status > 599 ||
        [204, 205, 304].includes(input.status)
      )
        fail(400, '模型响应状态无效');
      if (!['application/json', 'text/event-stream', 'text/plain'].includes(input.contentType))
        fail(400, '模型响应类型无效');
    } else if (input.status !== undefined || input.contentType !== undefined)
      fail(400, '不能重复发送响应头');
    if (
      input.chunk !== undefined &&
      (typeof input.chunk !== 'string' || input.chunk.length > 16384)
    )
      fail(413, '模型响应片段过大');
    const chunk = Buffer.from(input.chunk || '', 'utf8');
    item.bytes += chunk.length;
    if (item.bytes > 2 * 1024 * 1024) {
      item.stop(Object.assign(Error('本机模型响应超过大小限制'), { status: 413 }));
      fail(413, '本机模型响应超过大小限制');
    }
    item.sequence++;
    item.lastReceipt = relayReceipt(input);
    if (!item.started) {
      item.started = true;
      item.resolve(
        new Response(item.stream, {
          status: input.status,
          headers: { 'Content-Type': input.contentType },
        }),
      );
    }
    if (chunk.length) item.streamController.enqueue(chunk);
    if (input.done === true) {
      item.streamController.close();
      item.cleanup();
    }
    return { ok: true };
  }
  return { request, receive, image };
}
