import { body } from '../http-body.mjs';
import { fail, str } from '../validation.mjs';
import {
  assistantInstructions,
  knowledgeSources,
  retrieveKnowledge,
} from '../assistant-knowledge.mjs';
import { collectAssistantContext } from '../assistant-tools.mjs';

const MAX_HISTORY_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 1600;
const REQUESTS_PER_MINUTE = 12;
const WORKSPACE_TERMS =
  /协作台|宣传部|任务大厅|我的工作|工作资料|岗位|认领|成果|审核|邀请码|成员与账号|副部长|部长|附件|工时/;
const GENERAL_REQUEST = /(?:帮我|请).{0,4}(?:写一|写个|写份|写段|润色|改写|翻译|计算|起草|取名)/;
const CONTEXT_VIEWS = new Set([
  'all',
  'mine',
  'materials',
  'notifications',
  'review',
  'team',
  'account',
  'task',
]);

function historyFrom(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_HISTORY_MESSAGES)
    fail(400, `最多携带 ${MAX_HISTORY_MESSAGES} 条历史消息`);
  return value.map((message, index) => {
    if (!message || !['user', 'assistant'].includes(message.role))
      fail(400, `第 ${index + 1} 条历史消息角色无效`);
    return {
      role: message.role,
      content: str(message.content, `第 ${index + 1} 条历史消息`, MAX_MESSAGE_CHARS),
    };
  });
}

function completionText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) fail(502, '小宣暂时没有生成有效回答');
  return content.trim();
}

function pageContextFrom(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '页面上下文格式无效');
  const view = value.view === undefined ? undefined : str(value.view, '页面', 32);
  if (view && !CONTEXT_VIEWS.has(view)) fail(400, '页面上下文无效');
  const taskId = value.taskId === undefined ? undefined : str(value.taskId, '任务编号', 64);
  if (taskId && !/^[a-f0-9-]{36}$/i.test(taskId)) fail(400, '任务编号格式无效');
  return { ...(view ? { view } : {}), ...(taskId ? { taskId } : {}) };
}

function dedupeSources(sources) {
  return sources.filter(
    (item, index, list) => list.findIndex((candidate) => candidate.id === item.id) === index,
  );
}

export function createAssistantRoutes({
  get,
  all,
  apiKey = '',
  baseUrl = 'https://api.llm.ustc.edu.cn/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
} = {}) {
  const limits = new Map();
  let endpoint;
  try {
    endpoint = new URL(baseUrl.replace(/\/+$/, '') + '/chat/completions');
    if (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(endpoint.hostname))
      throw Error('insecure endpoint');
  } catch {
    endpoint = null;
  }

  function rateLimit(userId) {
    const time = Date.now();
    for (const [id, bucket] of limits) if (bucket.resetAt <= time) limits.delete(id);
    const bucket = limits.get(userId) || { count: 0, resetAt: time + 60000 };
    if (bucket.count >= REQUESTS_PER_MINUTE) fail(429, '提问过于频繁，请稍后再问小宣');
    bucket.count += 1;
    limits.set(userId, bucket);
  }

  return async function assistant({ path, method, req, user }) {
    if (path !== '/api/assistant/chat' || method !== 'POST') return;
    if (!apiKey.trim() || !endpoint) fail(503, '小宣问答尚未完成服务器配置');
    const input = await body(req, 16 * 1024);
    const question = str(input.question, '问题', 800);
    const history = historyFrom(input.history);
    const pageContext = pageContextFrom(input.context);
    rateLimit(user.id);

    const explicitGeneralRequest = GENERAL_REQUEST.test(question);
    const knowledge = explicitGeneralRequest ? [] : retrieveKnowledge(question);
    const assistantContext = explicitGeneralRequest
      ? { data: {}, sources: [], actions: [], liveContext: '' }
      : collectAssistantContext({ get, all }, user, question, pageContext);
    const mode =
      !explicitGeneralRequest &&
      (knowledge.length || assistantContext.sources.length || WORKSPACE_TERMS.test(question))
        ? 'workspace'
        : 'general';

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content: assistantInstructions(user, {
                knowledge,
                liveContext: assistantContext.liveContext,
                mode,
              }),
            },
            ...history,
            { role: 'user', content: question },
          ],
          temperature: mode === 'general' ? 0.5 : 0.2,
          max_tokens: 700,
          stream: false,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) fail(504, '小宣思考超时，请稍后重试');
      console.error('Assistant provider request failed:', error?.message || error);
      fail(502, '暂时无法连接小宣，请稍后重试');
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      console.error('Assistant provider returned status:', response.status);
      fail(502, '小宣服务暂时不可用，请稍后重试');
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      fail(502, '小宣服务返回了无法识别的内容');
    }
    return {
      answer: completionText(payload),
      sources: dedupeSources([...assistantContext.sources, ...knowledgeSources(knowledge)]),
      actions: assistantContext.actions,
      usedLiveData: assistantContext.sources.length > 0,
      mode,
    };
  };
}
