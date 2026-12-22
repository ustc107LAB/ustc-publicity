import { createNativeHandler } from './runtime.mjs';
import { createQoderBindings } from './adapter.mjs';
import { createPlatformBlobs } from './blobs.mjs';

export const DEFAULT_ORIGIN = 'https://ustcxuan-mt4n4e2k1na.qoder.zone';
const jsonError = (status, message) =>
  Response.json(
    { error: message },
    { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } },
  );
function origins(value) {
  return [
    ...new Set(
      String(value || DEFAULT_ORIGIN)
        .split(',')
        .map((entry) => {
          const url = new URL(entry.trim());
          if (url.protocol !== 'https:' || url.origin !== entry.trim().replace(/\/$/, ''))
            throw Error('PUBLIC_ORIGINS 必须为 HTTPS 站点地址');
          return url.origin;
        }),
    ),
  ];
}
function apiPath(path) {
  if (path.startsWith('/functions/v1/app/')) path = path.slice('/functions/v1/app'.length);
  path = path.replace(/^\/app-[a-z0-9-]+(?=\/api\/|\/health$)/, '');
  if (path === '/api/health') path = '/health';
  return /[\\%]/.test(path) || path.includes('//')
    ? null
    : path.startsWith('/api/') || path === '/health'
      ? path
      : null;
}

export function handlerFromEnvironment(env, createClient, createStorageClient) {
  let configured;
  return async (request, connection = {}) => {
    try {
      configured ??= (() => {
        const credentialKey = env('ASSISTANT_CREDENTIAL_KEY') || '';
        const setupCode = env('SETUP_CODE') || '',
          inviteCode = env('INVITE_CODE') || '';
        if (credentialKey.length < 32 || setupCode.length < 32 || inviteCode.length < 16)
          throw Object.assign(
            Error('请先配置 SETUP_CODE、INVITE_CODE、ASSISTANT_CREDENTIAL_KEY；迁移时须沿用原密钥'),
            { status: 503 },
          );
        const publicOrigins = origins(env('PUBLIC_ORIGINS'));
        const platformStorage = createStorageClient ? createStorageClient() : null;
        if (!platformStorage && !globalThis.__storageClientWarned) {
          globalThis.__storageClientWarned = true;
          console.error('Platform storage client unavailable; using legacy Supabase fallback');
        }
        const handler = createNativeHandler({
          allowEmpty: env('NATIVE_INITIALIZE_EMPTY') === 'true',
          bindings: (incoming) => {
            const bound = createQoderBindings(incoming, { createClient, env });
            return {
              ...bound,
              blobs: createPlatformBlobs(
                bound.supabase,
                bound.instanceId,
                'attachments',
                platformStorage,
              ),
            };
          },
          appOptions: {
            demo: false,
            // Every visitor arrives from the shared gateway peer, so a durable IP
            // bucket would let one anonymous caller lock out login for everyone.
            throttleByIp: false,
            secureCookies: true,
            setupCode,
            inviteCode,
            assistantCredentialKey: credentialKey,
            publicOrigins,
            assistantBrowserOrigins: String(
              env('ASSISTANT_BROWSER_ORIGINS') || 'https://api.llm.ustc.edu.cn',
            )
              .split(',')
              .map((value) => value.trim()),
            assistantAllowedHosts: String(env('ASSISTANT_ALLOWED_HOSTS') || '')
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean),
            llmApiKey: env('LLM_API_KEY') || '',
            llmBaseUrl: env('LLM_BASE_URL') || 'https://api.llm.ustc.edu.cn/v1',
            llmModel: env('LLM_MODEL') || 'deepseek-flash',
            releaseVersion: env('APP_RELEASE_VERSION') || 'qoder-native-candidate',
            releasedAt: env('APP_RELEASED_AT') || '',
          },
        });
        return { publicOrigins, handler };
      })();
      if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method))
        return jsonError(405, '不支持此请求方法');
      const incoming = new URL(request.url),
        path = apiPath(incoming.pathname);
      if (!path) return jsonError(404, '接口不存在');
      const origin = request.headers.get('origin');
      if (
        (origin && !configured.publicOrigins.includes(origin)) ||
        (!['GET', 'HEAD'].includes(request.method) && !origin)
      )
        return jsonError(403, '不允许跨站提交');
      // Use the configured public origin for app cookies and CSRF checks even
      // when the platform presents an internal function hostname to Deno.
      const target = new URL(path + incoming.search, configured.publicOrigins[0]);
      const headers = new Headers(request.headers);
      headers.delete('x-qsites-origin');
      headers.delete('x-qoder-user-context');
      const forwarded = new Request(target, {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
        ...(request.body ? { duplex: 'half' } : {}),
      });
      return await configured.handler(forwarded, connection);
    } catch (error) {
      const cause = error?.cause;
      const causeDetail = cause
        ? ' cause=' +
          JSON.stringify({
            name: cause.name,
            message: cause.message,
            status: cause.status,
            statusCode: cause.statusCode,
            keys: Object.getOwnPropertyNames(cause).slice(0, 12),
          })
        : '';
      console.error('Native Site request failed:', error?.message || String(error), causeDetail);
      return jsonError(
        error.status || 503,
        error.status ? error.message : '站点暂不可用，请稍后重试',
      );
    }
  };
}
