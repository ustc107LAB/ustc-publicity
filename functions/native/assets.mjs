import { createHash } from 'node:crypto';
import { gunzipSync } from 'fflate';
import { nativeContext } from './context.mjs';
import { remoteAssets } from './remote-assets.mjs';

const pending = new Map();
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function nativeAsset(name, blobs) {
  const spec = remoteAssets[name];
  if (!spec) throw Error('Unknown runtime asset');
  let request = pending.get(name);
  if (!request) {
    request = (async () => {
      const source = blobs || nativeContext().blobs;
      if (!source?.asset) throw Object.assign(Error('平台运行资源不可用'), { status: 503 });
      const compressed = await source.asset(spec.key, spec.compressed);
      const bytes = gunzipSync(compressed);
      if (bytes.length !== spec.raw.size || digest(bytes) !== spec.raw.sha256)
        throw Object.assign(Error('平台运行资源校验失败'), { status: 503 });
      return spec.wasm ? WebAssembly.compile(bytes) : bytes;
    })();
    pending.set(name, request);
    request.catch(() => pending.delete(name));
  }
  return request;
}
