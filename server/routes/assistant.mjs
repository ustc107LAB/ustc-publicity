import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { decryptAssistantApiKey, encryptAssistantApiKey } from '../assistant-credentials.mjs';
import {
  assistantInstructions,
  knowledgeSources,
  retrieveKnowledge,
} from '../assistant-knowledge.mjs';
import {
  ASSISTANT_TOOL_DEFINITIONS,
  collectAssistantContext,
  runAssistantToolCalls,
} from '../assistant-tools.mjs';
import {
  ensureMaterialIndexes,
  materialIndexStatus,
  retrieveIndexedMaterials,
} from '../assistant-material-index.mjs';
import { body } from '../http-body.mjs';
import { id, now, transaction } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { isMinister } from '../permissions.mjs';

const MAX_HISTORY_MESSAGES = 12;
const MAX_STORED_MESSAGES = 100;
const MAX_CONVERSATIONS = 50;
const MAX_MESSAGE_CHARS = 1600;
const MAX_COMPLETION_TOKENS = 2000;
const DEFAULT_REQUEST_TIMEOUT_MS = 90000;
const SHARED_DAILY_TOKEN_LIMIT = 1000000;
const REQUESTS_PER_MINUTE = 12;
const MAX_INFLIGHT_PER_USER = 2;
const UUID = /^[a-f0-9-]{36}$/i;
const WORKSPACE_TERMS =
  /协作台|宣传部|任务大厅|我的工作|工作资料|岗位|认领|成果|审核|邀请码|成员与账号|副部长|部长|附件|工时/;
const GENERAL_REQUEST = /(?:帮我|请).{0,4}(?:写一|写个|写份|写段|润色|改写|翻译|计算|起草|取名)/;
const LIVE_TOOL_HINT =
  /当前|现在|今天|还有|多少|哪些|有没有|未读|待办|待审核|可认领|缺|进度|截止|通知|消息|提醒/;
const ANSWER_STYLES = new Set(['concise', 'balanced', 'detailed']);
const CONTEXT_VIEWS = new Set([
  'all',
  'mine',
  'materials',
  'notifications',
  'review',
  'team',
  'account',
  'task',
  'assistant',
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

function jsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function conversationId(value) {
  const result = str(value, '对话编号', 64);
  if (!UUID.test(result)) fail(400, '对话编号格式无效');
  return result;
}

function storedMessages(all, userId, selectedConversationId, limit = MAX_STORED_MESSAGES) {
  return all(
    `SELECT id,role,content,sources_json,actions_json,mode,created_at,
      (SELECT rating FROM assistant_feedback f WHERE f.message_id=assistant_messages.id AND f.user_id=?) AS feedback_rating,
      (SELECT reason FROM assistant_feedback f WHERE f.message_id=assistant_messages.id AND f.user_id=?) AS feedback_reason
     FROM assistant_messages WHERE user_id=? AND conversation_id=?
     ORDER BY created_at DESC,rowid DESC LIMIT ?`,
    userId,
    userId,
    userId,
    selectedConversationId,
    limit,
  )
    .reverse()
    .map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      sources: jsonArray(message.sources_json),
      actions: jsonArray(message.actions_json),
      followups: all(
        'SELECT question FROM assistant_followups WHERE message_id=? ORDER BY position',
        message.id,
      ).map((item) => item.question),
      feedback: message.feedback_rating
        ? { rating: message.feedback_rating, reason: message.feedback_reason || '' }
        : null,
      mode: message.mode,
      createdAt: message.created_at,
    }));
}

function completionText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) fail(502, '小宣暂时没有生成有效回答');
  return content.trim();
}

function completionDelta(payload) {
  const content = payload?.choices?.[0]?.delta?.content;
  return typeof content === 'string' ? content : '';
}

function usageFrom(payload) {
  const usage = payload?.usage;
  if (!usage) return null;
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null;
  return { prompt, completion };
}

async function streamingCompletion(response, onDelta) {
  if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const payload = await response.json();
    const answer = completionText(payload);
    onDelta(answer);
    return { answer, usage: usageFrom(payload) };
  }
  if (!response.body) fail(502, '模型服务没有返回可读取的内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let answer = '';
  let usage = null;
  let finished = false;

  function consume(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      finished = true;
      return;
    }
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw Error('模型流式返回格式无效');
    }
    if (payload?.error) throw Error('模型流式生成失败');
    const reported = usageFrom(payload);
    if (reported) usage = reported;
    const delta = completionDelta(payload);
    if (delta) {
      answer += delta;
      onDelta(delta);
    }
  }

  while (!finished) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      consume(line);
      if (finished) break;
    }
    if (done) {
      if (buffer.trim()) consume(buffer.replace(/\r$/, ''));
      break;
    }
  }
  if (!answer.trim()) fail(502, '小宣暂时没有生成有效回答');
  return { answer: answer.trim(), usage };
}

function writeAssistantEvent(res, event) {
  if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(event) + '\n');
}

function pageContextFrom(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '页面上下文格式无效');
  const view = value.view === undefined ? undefined : str(value.view, '页面', 32);
  if (view && !CONTEXT_VIEWS.has(view)) fail(400, '页面上下文无效');
  const taskId = value.taskId === undefined ? undefined : str(value.taskId, '任务编号', 64);
  if (taskId && !UUID.test(taskId)) fail(400, '任务编号格式无效');
  return { ...(view ? { view } : {}), ...(taskId ? { taskId } : {}) };
}

function dedupeSources(sources) {
  return sources.filter(
    (item, index, list) => list.findIndex((candidate) => candidate.id === item.id) === index,
  );
}

function privateHostname(hostname) {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local'))
    return true;
  if (isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (isIP(value) === 6)
    return value === '::1' || value === '::' || /^f[cd]/.test(value) || /^fe[89ab]/.test(value);
  return false;
}

function privateAddress(address) {
  const value = String(address || '')
    .toLowerCase()
    .replace(/^::ffff:/, '');
  return privateHostname(value);
}

function providerEndpoint(value, allowLocal = false) {
  let endpoint;
  try {
    const base = new URL(String(value || '').replace(/\/+$/, '') + '/');
    if (base.protocol !== 'https:' && !(allowLocal && base.protocol === 'http:'))
      throw Error('insecure endpoint');
    if (base.username || base.password || base.search || base.hash) throw Error('invalid endpoint');
    if (!allowLocal && privateHostname(base.hostname)) throw Error('private endpoint');
    endpoint = new URL('chat/completions', base);
  } catch {
    fail(400, '请求地址必须是可公开访问的 HTTPS API 根地址');
  }
  return endpoint;
}

async function assertPublicProvider(endpoint, dnsLookup) {
  if (privateHostname(endpoint.hostname)) fail(400, '请求地址不能指向本机或内网');
  let addresses;
  try {
    addresses = await dnsLookup(endpoint.hostname, { all: true, verbatim: true });
  } catch {
    fail(400, '请求地址的域名无法解析');
  }
  if (!addresses?.length || addresses.some((entry) => privateAddress(entry.address)))
    fail(400, '请求地址解析到了本机或内网，已拒绝连接');
}

function estimatedTokens(messages, answer = '') {
  const promptChars = messages.reduce(
    (total, message) => total + String(message.content || '').length,
    0,
  );
  return {
    prompt: Math.max(1, Math.ceil(promptChars / 2.5)),
    completion: Math.max(1, Math.ceil(String(answer).length / 2.5)),
  };
}

function suggestedFollowups(question, mode, materials, intents = []) {
  const suggestions = [];
  if (materials.length) {
    suggestions.push('请把资料中的关键要求整理成检查清单');
    suggestions.push('能结合资料给我一个具体示例吗？');
  }
  if (intents.includes('my_work')) suggestions.push('其中哪一项最需要我先处理？');
  if (intents.includes('available_tasks')) suggestions.push('哪个任务最适合我现在认领？');
  if (intents.includes('review_queue')) suggestions.push('请按紧急程度帮我排列审核顺序');
  if (mode === 'general') {
    suggestions.push('能再详细解释一下吗？');
    suggestions.push('请举一个具体例子');
    suggestions.push('帮我总结成可执行的步骤');
  } else {
    suggestions.push('这件事下一步应该怎么做？');
    suggestions.push('有哪些容易忽略的注意事项？');
  }
  return [...new Set(suggestions)].filter((item) => item !== question).slice(0, 3);
}

export function createAssistantRoutes({
  db,
  get,
  all,
  run,
  apiKey = '',
  baseUrl = 'https://api.llm.ustc.edu.cn/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
  dnsLookup = lookup,
  uploadDir,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  credentialKey = '',
} = {}) {
  const limits = new Map();
  // A server-side provider is the fallback for members who have not saved a
  // personal key. Personal keys always take priority and have no workspace cap.
  const sharedProviderEnabled = Boolean(apiKey?.trim());

  function conversationFor(userId, value) {
    const selected = get(
      'SELECT * FROM assistant_conversations WHERE id=? AND user_id=?',
      conversationId(value),
      userId,
    );
    if (!selected) fail(404, '对话不存在或不属于当前账号');
    return selected;
  }

  function conversationList(userId) {
    const conversations = all(
      `SELECT c.id,c.title,c.created_at AS createdAt,c.updated_at AS updatedAt,
        (SELECT content FROM assistant_messages m WHERE m.conversation_id=c.id
         ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1) AS preview,
        (SELECT COUNT(*) FROM assistant_messages m WHERE m.conversation_id=c.id) AS messageCount
       FROM assistant_conversations c WHERE c.user_id=?
       ORDER BY c.updated_at DESC,c.rowid DESC`,
      userId,
    );
    let blankConversationSeen = false;
    return conversations.filter((conversation) => {
      const disposableBlank = conversation.title === '新对话' && conversation.messageCount === 0;
      if (!disposableBlank) return true;
      if (blankConversationSeen) return false;
      blankConversationSeen = true;
      return true;
    });
  }

  function reusableBlankConversation(userId) {
    return get(
      `SELECT c.id,c.user_id AS userId,c.title,
        c.created_at AS createdAt,c.updated_at AS updatedAt
       FROM assistant_conversations c
       WHERE c.user_id=? AND c.title='新对话'
        AND NOT EXISTS (
          SELECT 1 FROM assistant_messages m WHERE m.conversation_id=c.id
        )
       ORDER BY c.updated_at DESC,c.rowid DESC LIMIT 1`,
      userId,
    );
  }

  function createConversation(userId, title = '新对话') {
    if (
      get('SELECT COUNT(*) AS n FROM assistant_conversations WHERE user_id=?', userId).n >=
      MAX_CONVERSATIONS
    )
      fail(409, `每个账号最多保留 ${MAX_CONVERSATIONS} 个对话，请先删除不需要的对话`);
    const createdAt = now();
    const conversation = {
      id: id(),
      userId,
      title:
        String(title || '新对话')
          .trim()
          .slice(0, 40) || '新对话',
      createdAt,
      updatedAt: createdAt,
    };
    run(
      'INSERT INTO assistant_conversations (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)',
      conversation.id,
      conversation.userId,
      conversation.title,
      conversation.createdAt,
      conversation.updatedAt,
    );
    return conversation;
  }

  function latestConversation(userId) {
    return get(
      'SELECT * FROM assistant_conversations WHERE user_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 1',
      userId,
    );
  }

  function preferencesFor(userId) {
    const saved = get('SELECT * FROM assistant_preferences WHERE user_id=?', userId);
    return {
      answerStyle: saved?.answer_style || 'balanced',
      customInstructions: saved?.custom_instructions || '',
      shareMaterials: saved ? Boolean(saved.share_materials) : true,
      shareLiveData: saved ? Boolean(saved.share_live_data) : true,
      shareHistory: saved ? Boolean(saved.share_history) : true,
    };
  }

  function personalUsageFor(userId) {
    const usage = get(
      `SELECT COALESCE(SUM(prompt_tokens),0) AS promptTokens,
        COALESCE(SUM(completion_tokens),0) AS completionTokens,
        COALESCE(SUM(total_tokens),0) AS totalTokens,COUNT(*) AS requests
       FROM assistant_usage WHERE user_id=?
        AND provider_source='personal'
        AND date(created_at,'+8 hours')=date('now','+8 hours') AND status='completed'`,
      userId,
    );
    return { ...usage, scope: 'personal', dailyTokenLimit: null };
  }

  function sharedUsageForToday() {
    const usage = get(
      `SELECT COALESCE(SUM(prompt_tokens),0) AS promptTokens,
        COALESCE(SUM(completion_tokens),0) AS completionTokens,
        COALESCE(SUM(total_tokens),0) AS totalTokens,COUNT(*) AS requests
       FROM assistant_usage WHERE provider_source='shared'
        AND date(created_at,'+8 hours')=date('now','+8 hours') AND status='completed'`,
    );
    return { ...usage, scope: 'shared', dailyTokenLimit: SHARED_DAILY_TOKEN_LIMIT };
  }

  function publicSettings(user) {
    const personal = get('SELECT * FROM assistant_provider_settings WHERE user_id=?', user.id);
    const source = personal ? 'personal' : sharedProviderEnabled ? 'server' : 'none';
    return {
      hasPersonalConfig: Boolean(personal),
      hasApiKey: Boolean(personal?.api_key_ciphertext),
      hasSharedConfig: sharedProviderEnabled,
      baseUrl: personal?.base_url || baseUrl || 'https://api.llm.ustc.edu.cn/v1',
      model: personal?.model || model || 'deepseek-flash',
      source,
      updatedAt: personal?.updated_at || null,
      preferences: preferencesFor(user.id),
      usage:
        source === 'personal'
          ? personalUsageFor(user.id)
          : source === 'server'
            ? sharedUsageForToday()
            : { totalTokens: 0, requests: 0, scope: 'none', dailyTokenLimit: null },
      canManageUsage: isMinister(user),
    };
  }

  function conversationContext(userId, selectedConversationId, allowHistory) {
    if (!allowHistory) return { history: [], summary: '' };
    const allMessages = storedMessages(all, userId, selectedConversationId, MAX_STORED_MESSAGES);
    if (allMessages.length <= MAX_HISTORY_MESSAGES)
      return {
        history: allMessages.map(({ role, content }) => ({ role, content })),
        summary: '',
      };
    const recent = allMessages.slice(-MAX_HISTORY_MESSAGES);
    const older = allMessages.slice(0, -MAX_HISTORY_MESSAGES);
    const summary = older
      .slice(-30)
      .map(
        (message) =>
          `${message.role === 'user' ? '用户' : '小宣'}：${message.content.slice(0, 500)}`,
      )
      .join('\n')
      .slice(-6000);
    run(
      `INSERT INTO assistant_conversation_memory
        (conversation_id,summary,summarized_message_count,updated_at) VALUES (?,?,?,?)
       ON CONFLICT(conversation_id) DO UPDATE SET summary=excluded.summary,
        summarized_message_count=excluded.summarized_message_count,updated_at=excluded.updated_at`,
      selectedConversationId,
      summary,
      older.length,
      now(),
    );
    return {
      history: recent.map(({ role, content }) => ({ role, content })),
      summary,
    };
  }

  function providerFor(userId) {
    const personal = get('SELECT * FROM assistant_provider_settings WHERE user_id=?', userId);
    if (personal) {
      let personalApiKey;
      try {
        personalApiKey = decryptAssistantApiKey(personal.api_key_ciphertext, credentialKey);
      } catch {
        fail(503, '个人 API Key 无法解密，请在模型设置中重新保存');
      }
      return {
        apiKey: personalApiKey,
        endpoint: providerEndpoint(personal.base_url),
        model: personal.model,
        personal: true,
        source: 'personal',
      };
    }
    if (!sharedProviderEnabled) fail(503, '请先在小宣的模型设置中填写 API Key、请求地址和模型名称');
    return {
      apiKey: apiKey.trim(),
      endpoint: providerEndpoint(baseUrl, true),
      model,
      personal: false,
      source: 'shared',
    };
  }

  function rateLimit(userId) {
    const time = Date.now();
    for (const [key, bucket] of limits) if (bucket.resetAt <= time) limits.delete(key);
    const bucket = limits.get(userId) || { count: 0, resetAt: time + 60000 };
    if (bucket.count >= REQUESTS_PER_MINUTE) fail(429, '提问过于频繁，请稍后再问小宣');
    bucket.count += 1;
    limits.set(userId, bucket);
  }

  const inflight = new Map();
  let sharedReservedTokens = 0;
  function acquireInflight(userId) {
    const count = inflight.get(userId) || 0;
    if (count >= MAX_INFLIGHT_PER_USER)
      fail(429, '小宣还在回答你的上一个问题，请等回答结束后再提问');
    inflight.set(userId, count + 1);
  }
  function releaseInflight(userId) {
    const count = (inflight.get(userId) || 1) - 1;
    if (count <= 0) inflight.delete(userId);
    else inflight.set(userId, count);
  }

  function reserveSharedBudget(messages, completionLimit, mayUseTools) {
    const used = Number(sharedUsageForToday().totalTokens || 0);
    const promptCharacters = messages.reduce(
      (total, message) => total + String(message.content || '').length,
      0,
    );
    // Character count is deliberately conservative for Chinese text. Tool
    // queries reserve extra room for their result context and second round.
    const requested = Math.max(
      4096,
      promptCharacters * 2 +
        completionLimit +
        (mayUseTools
          ? 60000 +
            Math.min(512, completionLimit) +
            JSON.stringify(ASSISTANT_TOOL_DEFINITIONS).length
          : 0),
    );
    if (used + sharedReservedTokens + requested > SHARED_DAILY_TOKEN_LIMIT)
      fail(429, '共享模型今天已达到 100 万 token 额度，请填写个人 API Key 后继续使用');
    sharedReservedTokens += requested;
    return requested;
  }

  function releaseSharedBudget(amount) {
    sharedReservedTokens = Math.max(0, sharedReservedTokens - Number(amount || 0));
  }

  // Index builds parse office files and are CPU-heavy; keep them off the chat
  // request path. Material mutations still build synchronously for freshness.
  let indexBuild = null;
  let indexBuildAgain = false;
  function scheduleMaterialIndexes() {
    if (!uploadDir) return;
    if (indexBuild) {
      indexBuildAgain = true;
      return;
    }
    indexBuild = ensureMaterialIndexes({ db, get, all, run }, uploadDir)
      .catch((error) => console.error('Material index build failed:', error?.message || error))
      .finally(() => {
        indexBuild = null;
        if (indexBuildAgain) {
          indexBuildAgain = false;
          scheduleMaterialIndexes();
        }
      });
  }
  scheduleMaterialIndexes();

  function enabled(value, fallback) {
    if (value === undefined) return fallback;
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
  }

  return async function assistant({ path, method, req, res, user }) {
    if (path === '/api/assistant/settings' && method === 'GET') return publicSettings(user);
    if (path === '/api/assistant/settings' && method === 'PUT') {
      const input = await body(req, 8 * 1024);
      const current = get('SELECT * FROM assistant_provider_settings WHERE user_id=?', user.id);
      const currentPreferences = preferencesFor(user.id);
      const suppliedApiKey =
        typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : '';
      if (suppliedApiKey && suppliedApiKey.length > 1000) fail(400, 'API Key 不能超过 1000 个字符');
      const savingPersonalProvider = Boolean(current || suppliedApiKey);
      if (!savingPersonalProvider && !sharedProviderEnabled)
        fail(400, '当前没有可用的共享模型，请填写 API Key');
      const nextBaseUrl = savingPersonalProvider ? str(input.baseUrl, '请求地址', 500) : baseUrl;
      const nextModel = savingPersonalProvider ? str(input.model, '模型名称', 120) : model;
      if (savingPersonalProvider) {
        const endpoint = providerEndpoint(nextBaseUrl);
        await assertPublicProvider(endpoint, dnsLookup);
      }
      let encrypted = current?.api_key_ciphertext;
      if (suppliedApiKey) {
        try {
          encrypted = encryptAssistantApiKey(suppliedApiKey, credentialKey);
        } catch (error) {
          fail(503, error.message);
        }
      }
      const updatedAt = now();
      const answerStyle = input.answerStyle || currentPreferences.answerStyle;
      if (!ANSWER_STYLES.has(answerStyle)) fail(400, '回答风格设置无效');
      const customInstructions = str(
        input.customInstructions ?? currentPreferences.customInstructions,
        '个人回答偏好',
        500,
        true,
      );
      transaction(db, () => {
        if (savingPersonalProvider)
          run(
            `INSERT INTO assistant_provider_settings
              (user_id,api_key_ciphertext,base_url,model,updated_at) VALUES (?,?,?,?,?)
             ON CONFLICT(user_id) DO UPDATE SET
              api_key_ciphertext=excluded.api_key_ciphertext,base_url=excluded.base_url,
              model=excluded.model,updated_at=excluded.updated_at`,
            user.id,
            encrypted,
            nextBaseUrl.replace(/\/+$/, ''),
            nextModel,
            updatedAt,
          );
        run(
          `INSERT INTO assistant_preferences
            (user_id,answer_style,custom_instructions,share_materials,share_live_data,share_history,updated_at)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
            answer_style=excluded.answer_style,custom_instructions=excluded.custom_instructions,
            share_materials=excluded.share_materials,share_live_data=excluded.share_live_data,
            share_history=excluded.share_history,updated_at=excluded.updated_at`,
          user.id,
          answerStyle,
          customInstructions,
          enabled(input.shareMaterials, currentPreferences.shareMaterials) ? 1 : 0,
          enabled(input.shareLiveData, currentPreferences.shareLiveData) ? 1 : 0,
          enabled(input.shareHistory, currentPreferences.shareHistory) ? 1 : 0,
          updatedAt,
        );
      });
      return publicSettings(user);
    }
    if (path === '/api/assistant/settings' && method === 'DELETE') {
      run('DELETE FROM assistant_provider_settings WHERE user_id=?', user.id);
      return publicSettings(user);
    }
    if (path === '/api/assistant/settings/test' && method === 'POST') {
      const provider = providerFor(user.id);
      if (provider.personal) await assertPublicProvider(provider.endpoint, dnsLookup);
      const started = Date.now();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let response;
      try {
        response = await fetchImpl(provider.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${provider.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: provider.model,
            messages: [{ role: 'user', content: '请只回答：连接成功' }],
            max_tokens: 12,
            temperature: 0,
            stream: false,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) fail(504, '连接测试超过 15 秒，请检查请求地址或稍后重试');
        fail(502, '无法连接模型服务，请检查请求地址和网络状态');
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) {
        if ([401, 403].includes(response.status)) fail(400, 'API Key 无效或没有调用权限');
        if (response.status === 404) fail(400, '请求地址或模型名称不存在');
        if (response.status === 429) fail(400, '模型服务额度不足或请求过于频繁');
        fail(400, `模型服务返回错误（${response.status}）`);
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        fail(502, '模型服务返回了无法识别的内容');
      }
      completionText(payload);
      return { ok: true, latencyMs: Date.now() - started, model: provider.model };
    }
    if (path === '/api/assistant/material-index' && method === 'GET') {
      if (!isMinister(user)) fail(403, '仅部长可查看资料索引状态');
      return { files: materialIndexStatus({ all }) };
    }
    if (path === '/api/assistant/quality' && method === 'GET') {
      if (!isMinister(user)) fail(403, '仅部长可查看小宣质量概况');
      return {
        shared: sharedUsageForToday(),
        feedback: get(
          `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN rating='up' THEN 1 ELSE 0 END),0) AS positive,
            COALESCE(SUM(CASE WHEN rating='down' THEN 1 ELSE 0 END),0) AS negative
           FROM assistant_feedback`,
        ),
        today: get(
          `SELECT COUNT(*) AS requests,COUNT(DISTINCT user_id) AS users,
            COALESCE(SUM(total_tokens),0) AS totalTokens
           FROM assistant_usage WHERE date(created_at,'+8 hours')=date('now','+8 hours')
            AND status='completed'`,
        ),
        lowRatings: all(
          `SELECT f.message_id AS messageId,f.reason,f.created_at AS createdAt,
            COALESCE(NULLIF(u.nickname,''),u.name) AS userName,a.content AS answer,
            (SELECT q.content FROM assistant_messages q
             WHERE q.conversation_id=a.conversation_id AND q.role='user' AND q.rowid<a.rowid
             ORDER BY q.rowid DESC LIMIT 1) AS question
           FROM assistant_feedback f JOIN assistant_messages a ON a.id=f.message_id
            JOIN users u ON u.id=f.user_id WHERE f.rating='down'
           ORDER BY f.created_at DESC LIMIT 30`,
        ),
      };
    }
    const feedbackMatch = path.match(/^\/api\/assistant\/messages\/([a-f0-9-]{36})\/feedback$/i);
    if (feedbackMatch && method === 'POST') {
      const message = get(
        `SELECT id FROM assistant_messages
         WHERE id=? AND user_id=? AND role='assistant'`,
        feedbackMatch[1],
        user.id,
      );
      if (!message) fail(404, '回答不存在或不属于当前账号');
      const input = await body(req, 4 * 1024);
      if (!['up', 'down'].includes(input.rating)) fail(400, '反馈类型无效');
      const reason = str(input.reason, '反馈说明', 300, true);
      run(
        `INSERT INTO assistant_feedback (id,message_id,user_id,rating,reason,created_at)
         VALUES (?,?,?,?,?,?) ON CONFLICT(message_id,user_id) DO UPDATE SET
          rating=excluded.rating,reason=excluded.reason,created_at=excluded.created_at`,
        id(),
        message.id,
        user.id,
        input.rating,
        reason,
        now(),
      );
      return { feedback: { rating: input.rating, reason } };
    }

    if (path === '/api/assistant/conversations' && method === 'GET')
      return { conversations: conversationList(user.id) };
    if (path === '/api/assistant/conversations' && method === 'POST') {
      const input = await body(req, 4 * 1024);
      const requestedTitle = typeof input.title === 'string' ? input.title.trim() : '';
      return {
        conversation:
          (!requestedTitle && reusableBlankConversation(user.id)) ||
          createConversation(user.id, requestedTitle),
      };
    }
    const conversationMatch = path.match(/^\/api\/assistant\/conversations\/([a-f0-9-]{36})$/i);
    if (conversationMatch && method === 'GET') {
      const conversation = conversationFor(user.id, conversationMatch[1]);
      return {
        conversation,
        messages: storedMessages(all, user.id, conversation.id),
      };
    }
    if (conversationMatch && method === 'DELETE') {
      const conversation = conversationFor(user.id, conversationMatch[1]);
      run('DELETE FROM assistant_conversations WHERE id=? AND user_id=?', conversation.id, user.id);
      return { ok: true };
    }

    // Compatibility for the previous single-conversation client.
    if (path === '/api/assistant/history' && method === 'GET') {
      const conversation = latestConversation(user.id);
      return {
        conversationId: conversation?.id || null,
        messages: conversation ? storedMessages(all, user.id, conversation.id) : [],
      };
    }
    if (path === '/api/assistant/history' && method === 'DELETE') {
      const conversation = latestConversation(user.id);
      if (conversation)
        run('DELETE FROM assistant_messages WHERE conversation_id=?', conversation.id);
      return { ok: true };
    }

    if (path !== '/api/assistant/chat' || method !== 'POST') return;
    const input = await body(req, 16 * 1024);
    const question = str(input.question, '问题', 800);
    const streaming = input.stream === true;
    if (input.history !== undefined) historyFrom(input.history);
    const conversation = input.conversationId
      ? conversationFor(user.id, input.conversationId)
      : latestConversation(user.id) || createConversation(user.id);
    const preferences = preferencesFor(user.id);
    const { history, summary } = conversationContext(
      user.id,
      conversation.id,
      preferences.shareHistory,
    );
    const pageContext = pageContextFrom(input.context);
    const provider = providerFor(user.id);
    if (provider.personal) await assertPublicProvider(provider.endpoint, dnsLookup);
    rateLimit(user.id);
    acquireInflight(user.id);
    let sharedReservation = 0;
    try {
      if (preferences.shareMaterials) scheduleMaterialIndexes();
      const candidateMaterials = preferences.shareMaterials
        ? retrieveIndexedMaterials({ all }, question)
        : [];
      const explicitGeneralRequest =
        GENERAL_REQUEST.test(question) &&
        !WORKSPACE_TERMS.test(question) &&
        candidateMaterials.length === 0;
      const materials = explicitGeneralRequest ? [] : candidateMaterials;
      const knowledge = explicitGeneralRequest ? [] : retrieveKnowledge(question);
      const emptyContext = { intents: [], data: {}, sources: [], actions: [], liveContext: '' };
      let mode =
        !explicitGeneralRequest &&
        (knowledge.length || materials.length || WORKSPACE_TERMS.test(question))
          ? 'workspace'
          : 'general';
      let assistantContext =
        preferences.shareLiveData && !explicitGeneralRequest
          ? collectAssistantContext({ get, all }, user, question, pageContext)
          : emptyContext;
      if (assistantContext.sources.length) mode = 'workspace';
      // Known intents use deterministic, permission-filtered queries immediately.
      // Tools are reserved for ambiguous live-data questions that still need routing.
      const allowTools =
        !explicitGeneralRequest &&
        preferences.shareLiveData &&
        mode === 'workspace' &&
        assistantContext.sources.length === 0 &&
        LIVE_TOOL_HINT.test(question);
      const completionLimit =
        preferences.answerStyle === 'detailed'
          ? 3200
          : preferences.answerStyle === 'concise'
            ? 1200
            : MAX_COMPLETION_TOKENS;
      const buildMessages = (liveContext, toolsAvailable) => [
        {
          role: 'system',
          content: assistantInstructions(user, {
            knowledge,
            materials,
            liveContext,
            mode,
            preferences,
            conversationSummary: summary,
            toolsAvailable,
          }),
        },
        ...history,
        { role: 'user', content: question },
      ];
      if (!provider.personal)
        sharedReservation = reserveSharedBudget(
          buildMessages(assistantContext.liveContext, allowTools),
          completionLimit,
          allowTools,
        );

      const controller = new AbortController();
      const effectiveTimeout =
        Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
          ? requestTimeoutMs
          : DEFAULT_REQUEST_TIMEOUT_MS;
      const timeout = setTimeout(() => controller.abort(), effectiveTimeout);
      let clientDisconnected = false;
      let streamStarted = false;
      const abortForDisconnect = () => {
        if (!res.writableEnded) {
          clientDisconnected = true;
          controller.abort();
        }
      };
      if (streaming) res.once('close', abortForDisconnect);
      let answer;
      const usageTotal = { prompt: 0, completion: 0 };
      const recordUsage = (usage, messages, answerText = '') => {
        const value = usage || estimatedTokens(messages, answerText);
        usageTotal.prompt += value.prompt;
        usageTotal.completion += value.completion;
      };
      const beginStream = () => {
        if (streamStarted || res.destroyed || res.writableEnded) return;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.socket?.setNoDelay?.(true);
        res.flushHeaders?.();
        streamStarted = true;
      };
      const writeStatus = (message) => {
        if (!streaming) return;
        beginStream();
        writeAssistantEvent(res, { type: 'status', message });
      };
      const callProvider = async (payload, attempt = 0) => {
        const response = await fetchImpl(provider.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${provider.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        // One retry for transient provider errors. Even streaming requests are safe
        // to retry here because response bytes have not been forwarded to the client.
        if (!response.ok && (response.status === 429 || response.status >= 500) && attempt < 1) {
          try {
            await response.body?.cancel?.();
          } catch {
            // Some test doubles and providers expose no cancellable response body.
          }
          await new Promise((resolve) => setTimeout(resolve, 800));
          return callProvider(payload, attempt + 1);
        }
        return response;
      };
      try {
        writeStatus('正在理解问题…');
        let finalMessages;
        if (allowTools) {
          writeStatus('正在查询协作台实时数据…');
          const toolRoundMessages = buildMessages('', true);
          const toolResponse = await callProvider({
            model: provider.model,
            messages: toolRoundMessages,
            temperature: mode === 'general' ? 0.5 : 0.2,
            max_tokens: Math.min(512, completionLimit),
            stream: false,
            tools: ASSISTANT_TOOL_DEFINITIONS,
          });
          let toolPayload = null;
          if (toolResponse.ok) {
            try {
              toolPayload = await toolResponse.json();
            } catch {
              toolPayload = null;
            }
          }
          const toolCalls = Array.isArray(toolPayload?.choices?.[0]?.message?.tool_calls)
            ? toolPayload.choices[0].message.tool_calls
            : [];
          const planningAnswer =
            typeof toolPayload?.choices?.[0]?.message?.content === 'string'
              ? toolPayload.choices[0].message.content.trim()
              : '';
          if (toolPayload) recordUsage(usageFrom(toolPayload), toolRoundMessages, planningAnswer);
          if (toolCalls.length) {
            assistantContext = runAssistantToolCalls({ get, all }, user, toolCalls, pageContext);
            if (assistantContext.sources.length) mode = 'workspace';
            writeStatus('已取得实时数据，正在整理…');
            finalMessages = buildMessages(assistantContext.liveContext, false);
          } else {
            // Never trust a plain planning-round answer for a live-data question.
            // If tools are unsupported or ignored, answer in a separate grounded round.
            finalMessages = buildMessages(assistantContext.liveContext, false);
          }
        } else {
          finalMessages = buildMessages(assistantContext.liveContext, false);
        }

        if (answer === undefined) {
          writeStatus(
            materials.length
              ? '正在结合工作资料生成回答…'
              : assistantContext.sources.length
                ? '正在结合实时数据生成回答…'
                : '正在生成回答…',
          );
          const payload = {
            model: provider.model,
            messages: finalMessages,
            temperature: mode === 'general' ? 0.5 : 0.2,
            max_tokens: completionLimit,
            stream: streaming,
            ...(streaming ? { stream_options: { include_usage: true } } : {}),
          };
          let response = await callProvider(payload);
          if (!response.ok && response.status === 400 && payload.stream_options) {
            delete payload.stream_options;
            response = await callProvider(payload);
          }
          if (!response.ok) {
            console.error('Assistant provider returned status:', response.status);
            fail(502, `模型服务返回错误（${response.status}），请检查 API Key、请求地址和模型名称`);
          }
          if (streaming) {
            const completed = await streamingCompletion(response, (content) =>
              writeAssistantEvent(res, { type: 'delta', content }),
            );
            answer = completed.answer;
            recordUsage(completed.usage, finalMessages, answer);
          } else {
            let payloadJson;
            try {
              payloadJson = await response.json();
            } catch {
              fail(502, '模型服务返回了无法识别的内容');
            }
            answer = completionText(payloadJson);
            recordUsage(usageFrom(payloadJson), finalMessages, answer);
          }
        }
      } catch (error) {
        const message = controller.signal.aborted
          ? `小宣思考超过 ${Math.ceil(effectiveTimeout / 1000)} 秒，请再次尝试`
          : error?.status
            ? error.message
            : '暂时无法连接当前模型，请检查个人模型设置后重试';
        if (streamStarted) {
          if (!clientDisconnected) {
            writeAssistantEvent(res, { type: 'error', error: message });
            res.end();
          }
          return { __handled: true };
        }
        if (controller.signal.aborted) fail(504, message);
        if (error?.status) throw error;
        console.error('Assistant provider request failed:', error?.message || error);
        fail(502, message);
      } finally {
        clearTimeout(timeout);
        if (streaming) res.off('close', abortForDisconnect);
      }
      const materialSources = materials.flatMap((material) =>
        material.excerpts?.length
          ? material.excerpts.map((excerpt) => ({
              id: `MATERIAL-CHUNK-${excerpt.id}`,
              title: `${excerpt.sourceName} · ${excerpt.location}`,
              kind: 'material',
              updatedAt: material.updatedAt,
              href: `/api/attachments/${excerpt.attachmentId}?preview=1`,
            }))
          : [
              {
                id: `MATERIAL-${material.id}`,
                title: material.title,
                kind: 'material',
                updatedAt: material.updatedAt,
                href: '#materials',
              },
            ],
      );
      const sources = dedupeSources([
        ...assistantContext.sources,
        ...materialSources,
        ...knowledgeSources(knowledge),
      ]);
      const actions = materials.length
        ? [
            ...assistantContext.actions,
            { id: 'OPEN-MATERIALS', label: '查看工作资料', href: '#materials' },
          ]
        : assistantContext.actions;
      const createdAt = now();
      const title = conversation.title === '新对话' ? question.slice(0, 40) : conversation.title;
      const userMessageId = id();
      const assistantMessageId = id();
      const followups = suggestedFollowups(question, mode, materials, assistantContext.intents);
      const tokenEstimate = usageTotal;
      transaction(db, () => {
        run(
          `INSERT INTO assistant_messages
          (id,conversation_id,user_id,role,content,sources_json,actions_json,mode,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
          userMessageId,
          conversation.id,
          user.id,
          'user',
          question,
          '[]',
          '[]',
          mode,
          createdAt,
        );
        run(
          `INSERT INTO assistant_messages
          (id,conversation_id,user_id,role,content,sources_json,actions_json,mode,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
          assistantMessageId,
          conversation.id,
          user.id,
          'assistant',
          answer,
          JSON.stringify(sources),
          JSON.stringify(actions),
          mode,
          createdAt,
        );
        followups.forEach((followup, position) =>
          run(
            'INSERT INTO assistant_followups (message_id,position,question) VALUES (?,?,?)',
            assistantMessageId,
            position,
            followup,
          ),
        );
        run(
          `INSERT INTO assistant_usage
          (id,user_id,conversation_id,model,prompt_tokens,completion_tokens,total_tokens,status,provider_source,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
          id(),
          user.id,
          conversation.id,
          provider.model,
          tokenEstimate.prompt,
          tokenEstimate.completion,
          tokenEstimate.prompt + tokenEstimate.completion,
          'completed',
          provider.source,
          createdAt,
        );
        run(
          'UPDATE assistant_conversations SET title=?,updated_at=? WHERE id=? AND user_id=?',
          title,
          createdAt,
          conversation.id,
          user.id,
        );
        run(
          `DELETE FROM assistant_messages WHERE conversation_id=? AND rowid NOT IN
          (SELECT rowid FROM assistant_messages WHERE conversation_id=?
           ORDER BY created_at DESC,rowid DESC LIMIT ?)`,
          conversation.id,
          conversation.id,
          MAX_STORED_MESSAGES,
        );
      });
      const result = {
        answer,
        messageId: assistantMessageId,
        sources,
        actions,
        followups,
        conversationId: conversation.id,
        conversationTitle: title,
        usedLiveData: assistantContext.sources.length > 0,
        usedMaterials: materials.length > 0,
        mode,
        usage: provider.personal ? personalUsageFor(user.id) : sharedUsageForToday(),
      };
      if (streaming) {
        writeAssistantEvent(res, { type: 'done', ...result });
        res.end();
        return { __handled: true };
      }
      return result;
    } finally {
      releaseSharedBudget(sharedReservation);
      releaseInflight(user.id);
    }
  };
}
