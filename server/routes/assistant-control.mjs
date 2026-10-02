import { testProviderConnection } from '../assistant-connection.mjs';
import { encryptAssistantApiKey, decryptAssistantApiKey } from '../assistant-credentials.mjs';
import { materialIndexStatus } from '../assistant-material-index.mjs';
import { assertPublicProvider, providerEndpoint } from '../assistant-provider.mjs';
import { body } from '../http-body.mjs';
import { id, now, transaction } from '../store.mjs';
import { fail, str } from '../validation.mjs';
import { isMinister } from '../permissions.mjs';

const ANSWER_STYLES = new Set(['concise', 'balanced', 'detailed', 'unlimited']);

export function createAssistantControlRoutes({
  db,
  get,
  all,
  run,
  browserFor,
  browserBase,
  browserRelay,
  sharedProviderEnabled,
  baseUrl,
  model,
  browserOrigins,
  preferencesFor,
  personalUsageFor,
  sharedUsageForToday,
  credentialKey,
  dnsLookup,
  allowedProviderHosts,
  providerFor,
  fetchImpl,
}) {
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

  return async function assistantControl({ path, method, req, res, user }) {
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
        fail(
          400,
          browserMode ? '本机直连需要填写个人 API Key' : '当前没有可用的共享模型，请填写 API Key',
        );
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
        return await testProviderConnection(provider, fetchImpl, 30000, {
          dnsLookup,
          allowedHosts: allowedProviderHosts,
        });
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

    return undefined;
  };
}
