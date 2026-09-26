import { lookup } from 'node:dns/promises';
import { createBrowserRelay } from '../assistant-browser-relay.mjs';
import { testProviderConnection } from '../assistant-connection.mjs';
import {
  answerSources,
  cleanAssistantAnswer,
  createAnswerPresentation,
} from '../assistant-evidence.mjs';
import { encryptAssistantApiKey, decryptAssistantApiKey } from '../assistant-credentials.mjs';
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
import { materialIndexStatus, retrieveIndexedMaterials } from '../assistant-material-index.mjs';
import {
  chatDocumentImages,
  chatMessageContent,
  prepareChatAttachments,
  providerPayloadWithImages,
} from '../assistant-chat-attachments.mjs';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_MULTIPART_UPLOAD_BYTES,
  createAttachmentService,
} from '../attachments.mjs';
import {
  assertPublicProvider,
  completionText,
  createProviderResolver,
  DEFAULT_REQUEST_TIMEOUT_MS,
  estimatedTokens,
  providerEndpoint,
  streamingCompletion,
  usageFrom,
} from '../assistant-provider.mjs';
import {
  createAssistantConversationStore,
  MAX_STORED_MESSAGES,
} from '../assistant-conversations.mjs';
import { createAssistantGuardrails } from '../assistant-guardrails.mjs';
import { body, isMultipart, multipart } from '../http-body.mjs';
import { id, now, transaction } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { isMinister } from '../permissions.mjs';

const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 1600;
const MAX_COMPLETION_TOKENS = 2000;
const SHARED_DAILY_TOKEN_LIMIT = 10000000;
const UUID = /^[a-f0-9-]{36}$/i;
const WORKSPACE_TERMS =
  /协作台|宣传部|任务大厅|我的工作|工作资料|工作总结|历史任务|岗位|认领|成果|审核|邀请码|成员与账号|副部长|部长|附件|工时/;
const GENERAL_REQUEST = /(?:帮我|请).{0,4}(?:写一|写个|写份|写段|润色|改写|翻译|计算|起草|取名)/;
const LIVE_TOOL_HINT =
  /当前|现在|今天|还有|多少|哪些|有没有|未读|待办|待审核|可认领|缺|进度|截止|通知|消息|提醒|历史|以前|过去|做过|干过|参与|工时|上传|成果|作品/;
const ANSWER_STYLES = new Set(['concise', 'balanced', 'detailed', 'unlimited']);
const CONTEXT_VIEWS = new Set([
  'all',
  'mine',
  'managed',
  'materials',
  'showcase',
  'week',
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
  allowedProviderHosts = [],
  materialIndexJobs,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  credentialKey = '',
  browserOrigins = [],
  uploadDir,
} = {}) {
  const attachmentService = createAttachmentService({ run, uploadDir });
  const conversations = createAssistantConversationStore({ get, all, run });
  const browserRelay = createBrowserRelay();
  const {
    storedMessages,
    conversationFor,
    conversationList,
    reusableBlankConversation,
    createConversation,
    latestConversation,
    preferencesFor,
    personalUsageFor,
    conversationContext,
  } = conversations;
  const sharedUsageForToday = () => conversations.sharedUsageForToday(SHARED_DAILY_TOKEN_LIMIT);
  const { providerFor, sharedProviderEnabled } = createProviderResolver({
    get,
    apiKey,
    baseUrl,
    model,
    credentialKey,
  });
  const { rateLimit, acquireInflight, releaseInflight, reserveSharedBudget, releaseSharedBudget } =
    createAssistantGuardrails({
      sharedUsageForToday,
      toolDefinitions: ASSISTANT_TOOL_DEFINITIONS,
      dailyTokenLimit: SHARED_DAILY_TOKEN_LIMIT,
    });
  materialIndexJobs?.schedule();

  const browserFor = (userId) =>
    get('SELECT * FROM assistant_browser_settings WHERE user_id=?', userId);
  function browserBase(value) {
    const base = str(value, '请求地址', 500).replace(/\/+$/, '');
    let url;
    try {
      url = new URL(base);
    } catch {
      fail(400, '请求地址无效');
    }
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !browserOrigins.includes(url.origin)
    )
      fail(400, '该 HTTPS 模型地址尚未获准本机直连，请联系部长检查浏览器连接白名单');
    return base;
  }

  function publicSettings(user) {
    const personal = get('SELECT * FROM assistant_provider_settings WHERE user_id=?', user.id);
    const browser = browserFor(user.id);
    const activeBrowser = browser?.enabled ? browser : null;
    const source = activeBrowser
      ? 'browser'
      : personal
        ? 'personal'
        : sharedProviderEnabled
          ? 'server'
          : 'none';
    return {
      hasPersonalConfig: Boolean(personal),
      hasApiKey: Boolean(activeBrowser?.api_key_ciphertext || personal?.api_key_ciphertext),
      hasBrowserConfig: Boolean(browser),
      hasSharedConfig: sharedProviderEnabled,
      browserOrigins,
      baseUrl:
        activeBrowser?.base_url ||
        personal?.base_url ||
        baseUrl ||
        'https://api.llm.ustc.edu.cn/v1',
      model: activeBrowser?.model || personal?.model || model || 'deepseek-flash',
      source,
      updatedAt: activeBrowser?.updated_at || personal?.updated_at || null,
      preferences: preferencesFor(user.id),
      personalUsage: personalUsageFor(user.id),
      usage:
        source === 'personal' || source === 'browser'
          ? personalUsageFor(user.id)
          : source === 'server'
            ? sharedUsageForToday()
            : { totalTokens: 0, requests: 0, scope: 'none', dailyTokenLimit: null },
      canManageUsage: isMinister(user),
    };
  }

  function enabled(value, fallback) {
    if (value === undefined) return fallback;
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
  }

  async function readChatInput(req) {
    if (!isMultipart(req)) return { input: await body(req, 16 * 1024), uploaded: [] };
    const parsed = await multipart(req, {
      uploadDir,
      maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
      maxFileBytes: MAX_ATTACHMENT_BYTES,
      maxFields: 1,
      maxFieldBytes: 16 * 1024,
    });
    try {
      if (typeof parsed.fields.payload !== 'string') fail(400, '对话请求格式无效');
      const input = JSON.parse(parsed.fields.payload);
      if (!input || typeof input !== 'object' || Array.isArray(input))
        fail(400, '对话请求格式无效');
      return { input, uploaded: parsed.files };
    } catch (error) {
      await attachmentService.removeIncomingUploads(parsed.files);
      if (error.status) throw error;
      fail(400, '对话请求格式无效');
    }
  }

  function chatFilesForConversation(conversationId) {
    return all(
      `SELECT a.* FROM assistant_message_attachments ma
       JOIN assistant_messages m ON m.id=ma.message_id
       JOIN attachments a ON a.id=ma.attachment_id
       WHERE m.conversation_id=?`,
      conversationId,
    );
  }

  return async function assistant({ path, method, req, res, user }) {
    if (path === '/api/assistant/browser-credentials' && method === 'POST') {
      await body(req, 1024);
      const config = browserFor(user.id);
      if (!config?.enabled) fail(409, '账号的直连配置已停用或删除，请刷新模型设置');
      const baseUrl = browserBase(config.base_url);
      let apiKey;
      try {
        apiKey = decryptAssistantApiKey(config.api_key_ciphertext, credentialKey);
      } catch {
        fail(503, '直连 Key 无法解密，请重新保存配置或联系管理员');
      }
      res.setHeader('Cache-Control', 'no-store');
      return { baseUrl, model: config.model, apiKey, revision: config.revision };
    }
    if (path === '/api/assistant/browser-settings' && method === 'DELETE') {
      run('DELETE FROM assistant_browser_settings WHERE user_id=?', user.id);
      return publicSettings(user);
    }
    const browserResponse = path.match(/^\/api\/assistant\/browser-response\/([a-f0-9-]{36})$/i);
    if (browserResponse && method === 'POST')
      return browserRelay.receive(user.id, browserResponse[1], await body(req, 96 * 1024));
    const browserImage = path.match(/^\/api\/assistant\/browser-image\/([a-f0-9-]{36})\/([0-7])$/i);
    if (browserImage && method === 'GET') {
      const image = browserRelay.image(user.id, browserImage[1], Number(browserImage[2]));
      res.setHeader('Cache-Control', 'no-store');
      return { __binary: image.bytes, mime: image.mime, filename: 'assistant-image', inline: true };
    }
    if (path === '/api/assistant/settings' && method === 'GET') return publicSettings(user);
    if (path === '/api/assistant/settings' && method === 'PUT') {
      const input = await body(req, 8 * 1024);
      if (input.transport !== undefined && !['browser', 'server'].includes(input.transport))
        fail(400, '请求方式无效');
      const browserMode = input.transport === 'browser';
      const current = browserMode
        ? browserFor(user.id)
        : get('SELECT * FROM assistant_provider_settings WHERE user_id=?', user.id);
      const currentPreferences = preferencesFor(user.id);
      const preferencesOnly = input.preferencesOnly === true;
      const suppliedApiKey =
        typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : '';
      if (suppliedApiKey && suppliedApiKey.length > 1000) fail(400, 'API Key 不能超过 1000 个字符');
      if (preferencesOnly && suppliedApiKey) fail(400, '仅更新偏好时不能提交 API Key');
      if (
        !preferencesOnly &&
        !browserMode &&
        input.transport === undefined &&
        browserFor(user.id)?.enabled
      )
        fail(409, '账号已启用本机直连，请刷新后明确选择请求方式');
      const savingPersonalProvider = !preferencesOnly && Boolean(current || suppliedApiKey);
      if (!preferencesOnly && !savingPersonalProvider && (browserMode || !sharedProviderEnabled))
        fail(400, '当前没有可用的共享模型，请填写 API Key');
      const nextBaseUrl = savingPersonalProvider
        ? str(input.baseUrl, '请求地址', 500).replace(/\/+$/, '')
        : baseUrl;
      const nextModel = savingPersonalProvider ? str(input.model, '模型名称', 120) : model;
      if (savingPersonalProvider && browserMode) {
        browserBase(nextBaseUrl);
        if (!suppliedApiKey && current?.base_url !== nextBaseUrl)
          fail(400, '更换直连地址时请重新填写 API Key');
      } else if (savingPersonalProvider) {
        const endpoint = providerEndpoint(nextBaseUrl);
        await assertPublicProvider(endpoint, dnsLookup, allowedProviderHosts);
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
      const visionEnabled = enabled(input.visionEnabled, currentPreferences.visionEnabled);
      transaction(db, () => {
        if (savingPersonalProvider && browserMode)
          run(
            `INSERT INTO assistant_browser_settings (user_id,api_key_ciphertext,base_url,model,enabled,revision,updated_at)
            VALUES (?,?,?,?,1,?,?) ON CONFLICT(user_id) DO UPDATE SET
            api_key_ciphertext=excluded.api_key_ciphertext,base_url=excluded.base_url,model=excluded.model,
            enabled=1,revision=excluded.revision,updated_at=excluded.updated_at`,
            user.id,
            encrypted,
            nextBaseUrl,
            nextModel,
            id(),
            updatedAt,
          );
        if (!preferencesOnly && !browserMode)
          run(
            'UPDATE assistant_browser_settings SET enabled=0,revision=? WHERE user_id=?',
            id(),
            user.id,
          );
        if (savingPersonalProvider && !browserMode)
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
            (user_id,answer_style,custom_instructions,share_materials,share_live_data,share_history,vision_enabled,updated_at)
           VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
            answer_style=excluded.answer_style,custom_instructions=excluded.custom_instructions,
            share_materials=excluded.share_materials,share_live_data=excluded.share_live_data,
            share_history=excluded.share_history,vision_enabled=excluded.vision_enabled,
            updated_at=excluded.updated_at`,
          user.id,
          answerStyle,
          customInstructions,
          enabled(input.shareMaterials, currentPreferences.shareMaterials) ? 1 : 0,
          enabled(input.shareLiveData, currentPreferences.shareLiveData) ? 1 : 0,
          enabled(input.shareHistory, currentPreferences.shareHistory) ? 1 : 0,
          visionEnabled ? 1 : 0,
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
      if (browserFor(user.id)?.enabled) fail(409, '账号已启用本机直连，请在当前设备测试连接');
      const provider = providerFor(user.id);
      if (provider.personal)
        await assertPublicProvider(provider.endpoint, dnsLookup, allowedProviderHosts);
      try {
        return await testProviderConnection(provider, fetchImpl);
      } catch (error) {
        run(
          'INSERT INTO assistant_provider_errors (id,user_id,status,created_at) VALUES (?,?,?,?)',
          id(),
          user.id,
          String(error?.status || 'network'),
          now(),
        );
        throw error;
      }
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
        messages: storedMessages(user.id, conversation.id),
      };
    }
    if (conversationMatch && method === 'DELETE') {
      const conversation = conversationFor(user.id, conversationMatch[1]);
      const files = chatFilesForConversation(conversation.id);
      transaction(db, () => {
        run(
          'DELETE FROM assistant_conversations WHERE id=? AND user_id=?',
          conversation.id,
          user.id,
        );
        for (const file of files) run('DELETE FROM attachments WHERE id=?', file.id);
      });
      await attachmentService.removeFiles(files);
      return { ok: true };
    }

    // Compatibility for the previous single-conversation client.
    if (path === '/api/assistant/history' && method === 'GET') {
      const conversation = latestConversation(user.id);
      return {
        conversationId: conversation?.id || null,
        messages: conversation ? storedMessages(user.id, conversation.id) : [],
      };
    }
    if (path === '/api/assistant/history' && method === 'DELETE') {
      const conversation = latestConversation(user.id);
      if (conversation) {
        const files = chatFilesForConversation(conversation.id);
        transaction(db, () => {
          run('DELETE FROM assistant_messages WHERE conversation_id=?', conversation.id);
          for (const file of files) run('DELETE FROM attachments WHERE id=?', file.id);
        });
        await attachmentService.removeFiles(files);
      }
      return { ok: true };
    }

    if (path !== '/api/assistant/chat' || method !== 'POST') return;
    const { input, uploaded } = await readChatInput(req);
    try {
      const question = str(
        input.question || (uploaded.length ? '请概述我上传的附件。' : ''),
        '问题',
        800,
      );
      const streaming = input.stream === true;
      const browserProvider = input.transport === 'browser';
      if (input.transport !== undefined && !['browser', 'server'].includes(input.transport))
        fail(400, '请求方式无效');
      if (browserProvider && !streaming) fail(400, '本机直连需要流式连接');
      if (browserProvider && input.apiKey !== undefined) fail(400, '对话请求不能包含 API Key');
      const browserConfig = browserFor(user.id);
      if (browserProvider) {
        if (!browserConfig?.enabled || input.browserRevision !== browserConfig.revision)
          fail(409, '账号的直连配置已变更，请重新发送问题');
        browserBase(browserConfig.base_url);
      } else if (browserConfig?.enabled) fail(409, '账号已启用本机直连，请刷新页面后重试');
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
      const provider = browserProvider
        ? { model: browserConfig.model, personal: true, source: 'personal' }
        : providerFor(user.id);
      if (provider.personal && !browserProvider)
        await assertPublicProvider(provider.endpoint, dnsLookup, allowedProviderHosts);
      rateLimit(user.id);
      acquireInflight(user.id);
      let sharedReservation = 0;
      try {
        const preparedAttachments = await prepareChatAttachments(
          uploaded,
          preferences.visionEnabled,
        );
        const documentImages = chatDocumentImages(preparedAttachments);
        const userContent = chatMessageContent(
          question,
          preparedAttachments,
          preferences.visionEnabled,
        );
        const hasVisionImages = Array.isArray(userContent);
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
          preferences.answerStyle === 'unlimited'
            ? null
            : preferences.answerStyle === 'detailed'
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
              hasVisionImages,
            }),
          },
          ...history,
          { role: 'user', content: userContent },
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
        let rawAnswer;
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
        const imageCache = new Map();
        const callProvider = async (payload, attempt = 0) => {
          const response = browserProvider
            ? await browserRelay.request({
                userId: user.id,
                payload,
                images: documentImages,
                signal: controller.signal,
                emit: (event) => writeAssistantEvent(res, event),
              })
            : await fetchImpl(provider.endpoint, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${provider.apiKey}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(
                  hasVisionImages
                    ? await providerPayloadWithImages(payload, uploaded, documentImages, imageCache)
                    : payload,
                ),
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
              max_tokens: Math.min(512, completionLimit ?? 512),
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
              assistantContext = runAssistantToolCalls(
                { get, all },
                user,
                toolCalls,
                pageContext,
                question,
              );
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
              ...(completionLimit === null ? {} : { max_tokens: completionLimit }),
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
              fail(
                502,
                hasVisionImages && response.status === 400
                  ? '模型服务拒绝了图片请求（400）；请确认模型和接口支持识图，或在模型设置中取消勾选'
                  : `模型服务返回错误（${response.status}），请检查 API Key、请求地址和模型名称`,
              );
            }
            if (streaming) {
              const presentation = createAnswerPresentation();
              const completed = await streamingCompletion(response, (content) => {
                const visible = presentation.push(content);
                if (visible) writeAssistantEvent(res, { type: 'delta', content: visible });
              });
              rawAnswer = completed.answer;
              answer = presentation.finish();
              recordUsage(completed.usage, finalMessages, rawAnswer);
            } else {
              let payloadJson;
              try {
                payloadJson = await response.json();
              } catch {
                fail(502, '模型服务返回了无法识别的内容');
              }
              rawAnswer = completionText(payloadJson);
              answer = cleanAssistantAnswer(rawAnswer);
              recordUsage(usageFrom(payloadJson), finalMessages, rawAnswer);
            }
            if (!answer) fail(502, '小宣暂时没有生成有效回答');
          }
        } catch (error) {
          const message = controller.signal.aborted
            ? `小宣思考超过 ${Math.ceil(effectiveTimeout / 1000)} 秒，请再次尝试`
            : error?.status
              ? error.message
              : '暂时无法连接当前模型，请检查个人模型设置后重试';
          if (!clientDisconnected && !browserProvider) {
            try {
              run(
                'INSERT INTO assistant_provider_errors (id,user_id,status,created_at) VALUES (?,?,?,?)',
                id(),
                user.id,
                controller.signal.aborted ? 'timeout' : String(error?.status || 'network'),
                now(),
              );
            } catch (logError) {
              console.error('Assistant failure metric save failed:', logError?.message || logError);
            }
          }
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
          if (browserProvider) controller.abort();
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
        const sources = answerSources(
          rawAnswer,
          dedupeSources([
            ...assistantContext.sources,
            ...materialSources,
            ...knowledgeSources(knowledge),
          ]),
        );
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
        let prunedFiles = [];
        let storedFiles;
        try {
          storedFiles = await attachmentService.withUploadedAttachments(uploaded, user, (files) => {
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
              attachmentService.persist(files);
              files.forEach((file, position) =>
                run(
                  `INSERT INTO assistant_message_attachments
             (message_id,attachment_id,position,context_text) VALUES (?,?,?,?)`,
                  userMessageId,
                  file.id,
                  position,
                  preparedAttachments[position].contextText,
                ),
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
              prunedFiles = all(
                `SELECT a.* FROM assistant_message_attachments ma
           JOIN assistant_messages m ON m.id=ma.message_id
           JOIN attachments a ON a.id=ma.attachment_id
           WHERE m.conversation_id=? AND m.rowid NOT IN
           (SELECT rowid FROM assistant_messages WHERE conversation_id=?
            ORDER BY created_at DESC,rowid DESC LIMIT ?)`,
                conversation.id,
                conversation.id,
                MAX_STORED_MESSAGES,
              );
              run(
                `DELETE FROM assistant_messages WHERE conversation_id=? AND rowid NOT IN
          (SELECT rowid FROM assistant_messages WHERE conversation_id=?
           ORDER BY created_at DESC,rowid DESC LIMIT ?)`,
                conversation.id,
                conversation.id,
                MAX_STORED_MESSAGES,
              );
              for (const file of prunedFiles) run('DELETE FROM attachments WHERE id=?', file.id);
            });
            return files;
          });
        } catch (error) {
          console.error('Assistant conversation save failed:', error?.message || error);
          if (streaming && res.headersSent) {
            writeAssistantEvent(res, {
              type: 'error',
              error: '回答已生成，但对话保存失败，请重试',
            });
            res.end();
            return { __handled: true };
          }
          throw error;
        }
        await attachmentService.removeFiles(prunedFiles);
        const result = {
          answer,
          messageId: assistantMessageId,
          userMessageId,
          attachments: storedFiles.map(({ id, originalName, mime, size }) => ({
            id,
            original_name: originalName,
            mime,
            size,
          })),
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
    } finally {
      await attachmentService.removeIncomingUploads(uploaded);
    }
  };
}
