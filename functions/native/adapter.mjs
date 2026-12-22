const instancePattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createQoderBindings(request, { createClient, env, fetch = globalThis.fetch }) {
  const instanceId = request.headers.get('x-instance-id');
  if (!instancePattern.test(instanceId || ''))
    throw Object.assign(Error('站点数据库上下文不可用'), { status: 503 });
  const endpoint = new URL(env('SUPABASE_URL'));
  const key = env('SUPABASE_ANON_KEY');
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    typeof key !== 'string' ||
    !key.trim()
  )
    throw Object.assign(Error('平台数据库绑定不可用'), { status: 503 });
  const routedFetch = async (input, options) => {
    const outgoing = new Request(input, options),
      url = new URL(outgoing.url);
    const rest = url.pathname === '/rest/v1' || url.pathname.startsWith('/rest/v1/');
    const storage =
      url.pathname.startsWith('/storage/v1/object/attachments/') ||
      (outgoing.method === 'DELETE' && url.pathname === '/storage/v1/object/attachments');
    if (
      url.origin !== endpoint.origin ||
      url.username ||
      url.password ||
      url.hash ||
      (!rest && !storage) ||
      /[\\]/.test(url.pathname)
    )
      throw Error('Unsupported platform data destination');
    const headers = new Headers(outgoing.headers);
    for (const name of ['cookie', 'x-qsites-origin', 'x-qoder-user-context']) headers.delete(name);
    headers.set('x-instance-id', instanceId);
    headers.set('apikey', key);
    headers.set('authorization', `Bearer ${key}`);
    const response = await fetch(
      new Request(outgoing, { headers, redirect: 'manual', credentials: 'omit' }),
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw Error('Platform data binding redirected');
    }
    return response;
  };
  return {
    instanceId,
    supabase: createClient(endpoint.origin, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: routedFetch },
    }),
  };
}
