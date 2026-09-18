import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { decryptAssistantApiKey, encryptAssistantApiKey } from '../assistant-credentials.mjs';
import {
  assistantInstructions,
  knowledgeSources,
  retrieveKnowledge,
} from '../assistant-knowledge.mjs';
import { collectAssistantContext } from '../assistant-tools.mjs';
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
const DEFAULT_DAILY_TOKEN_LIMIT = 50000;
const REQUESTS_PER_MINUTE = 12;
const UUID = /^[a-f0-9-]{36}$/i;
const WORKSPACE_TERMS =
  /协作台|宣传部|任务大厅|我的工作|工作资料|岗位|认领|成果|审核|邀请码|成员与账号|副部长|部长|附件|工时/;
const GENERAL_REQUEST = /(?:帮我|请).{0,4}(?:写一|写个|写份|写段|润色|改写|翻译|计算|起草|取名)/;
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

async function streamingCompletion(response, onDelta) {
  if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const answer = completionText(await response.json());
    onDelta(answer);
    return answer;
  }
  if (!response.body) fail(502, '模型服务没有返回可读取的内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let answer = '';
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
  return answer.trim();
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
  // Direct createApp users without a credential-encryption key retain the old
  // shared provider behavior. Normal web startup always generates a key and
  // therefore requires every member to save a personal provider configuration.
  const sharedProviderEnabled = Boolean(apiKey?.trim() && !credentialKey?.trim());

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
    return all(
      `SELECT c.id,c.title,c.created_at AS createdAt,c.updated_at AS updatedAt,
        (SELECT content FROM assistant_messages m WHERE m.conversation_id=c.id
         ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1) AS preview,
        (SELECT COUNT(*) FROM assistant_messages m WHERE m.conversation_id=c.id) AS messageCount
       FROM assistant_conversations c WHERE c.user_id=?
       ORDER BY c.updated_at DESC,c.rowid DESC`,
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

  function dailyTokenLimit() {
    const value = Number(
      get("SELECT value FROM workspace_settings WHERE setting_key='assistant_daily_token_limit'")
        ?.value,
    );
    return Number.isInteger(value) && value >= 1000 ? value : DEFAULT_DAILY_TOKEN_LIMIT;
  }

  function usageFor(userId) {
    const usage = get(
      `SELECT COALESCE(SUM(prompt_tokens),0) AS promptTokens,
        COALESCE(SUM(completion_tokens),0) AS completionTokens,
        COALESCE(SUM(total_tokens),0) AS totalTokens,COUNT(*) AS requests
       FROM assistant_usage WHERE user_id=?
        AND date(created_at,'+8 hours')=date('now','+8 hours') AND status='completed'`,
      userId,
    );
    return { ...usage, dailyTokenLimit: dailyTokenLimit() };
  }

  function publicSettings(user) {
    const personal = get('SELECT * FROM assistant_provider_settings WHERE user_id=?', user.id);
    return {
      hasPersonalConfig: Boolean(personal),
      hasApiKey: Boolean(personal?.api_key_ciphertext),
      baseUrl: personal?.base_url || baseUrl || 'https://api.llm.ustc.edu.cn/v1',
      model: personal?.model || model || 'deepseek-flash',
      source: personal ? 'personal' : sharedProviderEnabled ? 'server' : 'none',
      updatedAt: personal?.updated_at || null,
      preferences: preferencesFor(user.id),
      usage: usageFor(user.id),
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
      };
    }
    if (!sharedProviderEnabled) fail(503, '请先在小宣的模型设置中填写 API Key、请求地址和模型名称');
    return {
      apiKey: apiKey.trim(),
      endpoint: providerEndpoint(baseUrl, true),
      model,
      personal: false,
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
      const nextBaseUrl = str(input.baseUrl, '请求地址', 500);
      const nextModel = str(input.model, '模型名称', 120);
      const endpoint = providerEndpoint(nextBaseUrl);
      await assertPublicProvider(endpoint, dnsLookup);
      const suppliedApiKey =
        typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : '';
      if (suppliedApiKey && suppliedApiKey.length > 1000) fail(400, 'API Key 不能超过 1000 个字符');
      if (!suppliedApiKey && !current) fail(400, '首次配置时请填写 API Key');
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
        if (input.dailyTokenLimit !== undefined && isMinister(user)) {
          const limit = Number(input.dailyTokenLimit);
          if (!Number.isInteger(limit) || limit < 1000 || limit > 2000000)
            fail(400, '每日 token 上限须在 1000–2000000 之间');
          run(
            `INSERT INTO workspace_settings (setting_key,value) VALUES ('assistant_daily_token_limit',?)
             ON CONFLICT(setting_key) DO UPDATE SET value=excluded.value`,
            String(limit),
          );
        }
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
      return { conversation: createConversation(user.id, input.title) };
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
    const currentUsage = usageFor(user.id);
    if (currentUsage.totalTokens >= currentUsage.dailyTokenLimit)
      fail(
        429,
        `今天已达到 ${currentUsage.dailyTokenLimit} token 使用上限，请明天再试或联系部长调整`,
      );

    if (preferences.shareMaterials && uploadDir)
      await ensureMaterialIndexes({ db, get, all, run }, uploadDir);
    const candidateMaterials = preferences.shareMaterials
      ? retrieveIndexedMaterials({ all }, question)
      : [];
    const explicitGeneralRequest =
      GENERAL_REQUEST.test(question) &&
      !WORKSPACE_TERMS.test(question) &&
      candidateMaterials.length === 0;
    const materials = explicitGeneralRequest ? [] : candidateMaterials;
    const knowledge = explicitGeneralRequest ? [] : retrieveKnowledge(question);
    const assistantContext =
      explicitGeneralRequest || !preferences.shareLiveData
        ? { data: {}, sources: [], actions: [], liveContext: '' }
        : collectAssistantContext({ get, all }, user, question, pageContext);
    const mode =
      !explicitGeneralRequest &&
      (knowledge.length ||
        materials.length ||
        assistantContext.sources.length ||
        WORKSPACE_TERMS.test(question))
        ? 'workspace'
        : 'general';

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

    const modelMessages = [
      {
        role: 'system',
        content: assistantInstructions(user, {
          knowledge,
          materials,
          liveContext: assistantContext.liveContext,
          mode,
          preferences,
          conversationSummary: summary,
        }),
      },
      ...history,
      { role: 'user', content: question },
    ];
    const completionLimit =
      preferences.answerStyle === 'detailed'
        ? 3200
        : preferences.answerStyle === 'concise'
          ? 1200
          : MAX_COMPLETION_TOKENS;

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
    let response;
    let answer;
    try {
      response = await fetchImpl(provider.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: provider.model,
          messages: modelMessages,
          temperature: mode === 'general' ? 0.5 : 0.2,
          max_tokens: completionLimit,
          stream: streaming,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        console.error('Assistant provider returned status:', response.status);
        fail(502, `模型服务返回错误（${response.status}），请检查 API Key、请求地址和模型名称`);
      }
      if (streaming) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        streamStarted = true;
        answer = await streamingCompletion(response, (content) =>
          writeAssistantEvent(res, { type: 'delta', content }),
        );
      } else {
        let payload;
        try {
          payload = await response.json();
        } catch {
          fail(502, '模型服务返回了无法识别的内容');
        }
        answer = completionText(payload);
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
    const createdAt = now();
    const title = conversation.title === '新对话' ? question.slice(0, 40) : conversation.title;
    const userMessageId = id();
    const assistantMessageId = id();
    const followups = suggestedFollowups(question, mode, materials, assistantContext.intents);
    const tokenEstimate = estimatedTokens(modelMessages, answer);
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
          (id,user_id,conversation_id,model,prompt_tokens,completion_tokens,total_tokens,status,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        id(),
        user.id,
        conversation.id,
        provider.model,
        tokenEstimate.prompt,
        tokenEstimate.completion,
        tokenEstimate.prompt + tokenEstimate.completion,
        'completed',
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
      usage: usageFor(user.id),
    };
    if (streaming) {
      writeAssistantEvent(res, { type: 'done', ...result });
      res.end();
      return { __handled: true };
    }
    return result;
  };
}
