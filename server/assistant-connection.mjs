import { fail } from './validation.mjs';
import { lookup } from 'node:dns/promises';
import { fetchProvider, providerJson } from './assistant-provider.mjs';

// This probes the same streaming endpoint as chat. A valid response confirms
// connection and authorization; the user's next question verifies answer quality.
export async function testProviderConnection(provider, fetchImpl, timeoutMs = 30000, network = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const request = () =>
      fetchProvider(
        provider.endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${provider.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: provider.model,
            messages: [{ role: 'user', content: '请只回答：连接成功' }],
            max_tokens: 32,
            stream: true,
          }),
          signal: controller.signal,
        },
        { personal: provider.personal, fetchImpl, dnsLookup: lookup, ...network },
      );
    let response = await request();
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel?.();
      response = await request();
    }
    if (!response.ok) {
      if ([401, 403].includes(response.status)) fail(400, 'API Key 无效或没有调用权限');
      if (response.status === 404) fail(400, '请求地址或模型名称不存在');
      if (response.status === 429) fail(400, '模型服务额度不足或请求过于频繁');
      fail(400, `模型服务返回错误（${response.status}）`);
    }
    const type = response.headers.get('content-type') || '';
    if (type.includes('application/json')) {
      let payload;
      try {
        payload = await providerJson(response);
      } catch (error) {
        if (controller.signal.aborted || error?.status) throw error;
        fail(502, '模型服务返回了无法识别的内容');
      }
      if (payload?.error || !Array.isArray(payload?.choices) || payload.choices.length === 0)
        fail(502, '模型服务返回了无法识别的内容');
    } else if (type.includes('text/event-stream')) {
      await response.body?.cancel?.();
    } else {
      fail(502, '模型服务返回了无法识别的内容');
    }
    return { ok: true, latencyMs: Date.now() - started, model: provider.model };
  } catch (error) {
    if (controller.signal.aborted)
      fail(504, '连接检测 30 秒内未完成；设置已保存，可重试检测或直接提问');
    if (error?.status) throw error;
    fail(502, '无法连接模型服务，请检查请求地址和网络状态');
  } finally {
    clearTimeout(timeout);
  }
}
