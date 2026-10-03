import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-http-behavior-'));
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir: join(dir, 'uploads'),
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { app, base, dir };
}

async function login(base, account) {
  const response = await fetch(base + '/api/web/demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account }),
  });
  return response.headers.get('set-cookie').split(';')[0];
}

// fetch/undici decompresses transparently, so the decoded body cannot tell us what
// crossed the wire; Content-Length is the wire size.
async function head(base, path, headers) {
  const response = await fetch(base + path, { headers });
  const body = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    wire: Number(response.headers.get('content-length') ?? body.length),
    decoded: body.length,
    encoding: response.headers.get('content-encoding') || '',
    etag: response.headers.get('etag') || '',
    vary: response.headers.get('vary') || '',
  };
}

test('静态资源按 Accept-Encoding 提供 gzip/brotli 且每个编码有独立 ETag', async (t) => {
  const { base } = await fixture(t);
  const identity = await head(base, '/style.css', { 'accept-encoding': 'identity' });
  const gzip = await head(base, '/style.css', { 'accept-encoding': 'gzip' });
  const brotli = await head(base, '/style.css', { 'accept-encoding': 'br' });

  assert.equal(identity.status, 200);
  assert.equal(identity.encoding, '');
  assert.ok(identity.wire > 10000, `expected the full stylesheet, got ${identity.wire} bytes`);

  assert.equal(gzip.encoding, 'gzip');
  assert.equal(brotli.encoding, 'br');
  // style.css is ~57 KB of CSS; anything close to the raw size means nothing was compressed.
  assert.ok(gzip.wire < identity.wire / 3, `gzip ${gzip.wire} vs raw ${identity.wire}`);
  assert.ok(brotli.wire < identity.wire / 3, `brotli ${brotli.wire} vs raw ${identity.wire}`);
  assert.equal(brotli.decoded, identity.decoded, 'the decoded bytes must be identical');
  assert.equal(brotli.vary, 'Accept-Encoding');

  // Separate representations must not share an ETag, or a cache would answer a gzip
  // request with a brotli ETag (or a 304 for a variant it never stored).
  assert.notEqual(identity.etag, gzip.etag);
  assert.notEqual(gzip.etag, brotli.etag);

  const revalidated = await head(base, '/style.css', {
    'accept-encoding': 'br',
    'if-none-match': brotli.etag,
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.wire, 0);

  const mismatched = await head(base, '/style.css', {
    'accept-encoding': 'gzip',
    'if-none-match': brotli.etag,
  });
  assert.equal(mismatched.status, 200, 'a brotli ETag must not satisfy a gzip request');
  assert.equal(mismatched.encoding, 'gzip');
});

test('较大 JSON 响应会被压缩，极小响应保持原样', async (t) => {
  const { base } = await fixture(t);
  const cookie = await login(base, 'minister');
  const large = await head(base, '/api/tasks', { 'accept-encoding': 'br', cookie });
  const rawLarge = await head(base, '/api/tasks', { 'accept-encoding': 'identity', cookie });
  assert.equal(large.status, 200);
  assert.equal(large.encoding, 'br');
  assert.equal(large.decoded, rawLarge.decoded);
  assert.ok(large.wire < rawLarge.wire, `compressed ${large.wire} vs raw ${rawLarge.wire}`);

  // /api/config is a few dozen bytes; compressing it would cost more than it saves.
  const tiny = await head(base, '/api/config', { 'accept-encoding': 'br' });
  assert.equal(tiny.status, 200);
  assert.equal(tiny.encoding, '');
});

test('Content-Disposition 的头文件名参数永远不含裸引号或反斜杠', async (t) => {
  const { base } = await fixture(t);
  const cookie = await login(base, 'member-b');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

  // original_name is normalised before it is stored: undici percent-encodes a quote in the
  // multipart filename, and attachments.mjs rejects backslashes outright. The central
  // sanitiser in http-server.mjs is therefore the backstop that keeps every present and
  // future caller safe rather than a fix for an exploitable path.
  for (const [name, expected] of [
    ['avatar"quote.png', 'avatar%22quote.png'],
    ['头像.png', '__.png'],
  ]) {
    const form = new FormData();
    form.append('nickname', '测试成员');
    form.append('avatar', new Blob([png], { type: 'image/png' }), name);
    const uploaded = await fetch(base + '/api/profile', {
      method: 'PUT',
      headers: { cookie },
      body: form,
    });
    assert.equal(uploaded.status, 200, `upload of ${name} failed`);

    const me = await (await fetch(base + '/api/me', { headers: { cookie } })).json();
    const avatar = await fetch(base + me.avatarUrl, { headers: { cookie } });
    assert.equal(avatar.status, 200);
    const disposition = avatar.headers.get('content-disposition');
    assert.match(disposition, /^inline; filename="[^"\\]*"; filename\*=UTF-8''/);
    assert.equal(
      (disposition.match(/"/g) || []).length,
      2,
      `the quoted filename must stay a single balanced token: ${disposition}`,
    );
    assert.ok(
      disposition.includes(`filename="${expected}"`),
      `expected the folded name ${expected} in ${disposition}`,
    );
  }

  // A backslash never reaches storage at all.
  const rejected = new FormData();
  rejected.append('avatar', new Blob([png], { type: 'image/png' }), 'avatar\\slash.png');
  const refused = await fetch(base + '/api/profile', {
    method: 'PUT',
    headers: { cookie },
    body: rejected,
  });
  assert.equal(refused.status, 400);
});

test('Origin 校验接受显式配置的公开来源，仍然拒绝其他来源', async (t) => {
  const { base } = await fixture(t, { publicOrigins: ['https://publicity.example.org'] });
  const body = JSON.stringify({ studentId: 'PB25330001', name: '外部客户端' });
  const crossSite = await fetch(base + '/api/web/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.net' },
    body,
  });
  assert.equal(crossSite.status, 403);

  // A proxy that rewrites Host used to break every write; the configured origin is trusted.
  const allowed = await fetch(base + '/api/web/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://publicity.example.org' },
    body,
  });
  assert.notEqual(allowed.status, 403);
});

test('非法 PUBLIC_ORIGINS 在构造时就报错而不是静默放行', async (t) => {
  assert.throws(
    () =>
      createApp({
        demo: true,
        database: ':memory:',
        uploadDir: join(tmpdir(), 'ustc-origin-invalid'),
        publicOrigins: ['not-an-origin'],
      }),
    /PUBLIC_ORIGINS/,
  );
});
