import { createHash, randomUUID } from 'node:crypto';

const CHUNK_BYTES = 4 * 1024 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function createPlatformBlobs(
  client,
  instanceId,
  bucket = 'attachments',
  platformStorage = null,
) {
  const prefix = `native-v1/${instanceId}/`;
  const storage = client.storage.from(bucket);
  // Objects are shared by every isolate of this site. The platform's instance ID
  // can differ between the import request and later requests, so accept any
  // native-v1 UUID namespace rather than only this request's header value.
  const keyIsLocal = (key) =>
    typeof key === 'string' &&
    /^native-v1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      key,
    );
  const downloadBytes = async (key, label) => {
    try {
      if (platformStorage) {
        const response = await platformStorage.download(key);
        return Buffer.from(await response.arrayBuffer());
      }
      const result = await storage.download(key);
      if (result.error) throw result.error;
      return Buffer.from(await result.data.arrayBuffer());
    } catch (error) {
      console.error(
        JSON.stringify({
          type: 'storage_read_failed',
          label,
          key: key.slice(0, 100),
          error: error?.message || String(error),
          cause: error?.cause?.message,
        }),
      );
      throw Object.assign(Error(label), { status: 503, cause: error });
    }
  };
  const uploadBytes = async (key, bytes) => {
    if (platformStorage) {
      await platformStorage.upload(key, bytes, {
        contentType: 'application/octet-stream',
        upsert: false,
      });
      return;
    }
    const result = await storage.upload(key, bytes, {
      contentType: 'application/octet-stream',
      upsert: false,
    });
    if (result.error) throw result.error;
  };
  const removeObjects = async (keys) => {
    if (platformStorage) {
      await platformStorage.remove(keys);
      return;
    }
    const result = await storage.remove(keys);
    if (result.error) throw result.error;
  };
  return {
    chunkBytes: CHUNK_BYTES,
    downloadObject: (key) => downloadBytes(key, '平台业务数据读取失败'),
    async put(bytes) {
      if (bytes.length > CHUNK_BYTES) throw Error('Platform object chunk too large');
      const key = prefix + randomUUID();
      try {
        await uploadBytes(key, bytes);
      } catch (error) {
        throw Object.assign(Error('附件写入平台存储失败'), { status: 503, cause: error });
      }
      const tracked = await client
        .from('publicity_native_objects')
        .insert({ id: key, created_at: new Date().toISOString() });
      if (tracked.error) {
        await removeObjects([key]).catch(() => {});
        throw Object.assign(Error('附件清单写入失败'), { status: 503, cause: tracked.error });
      }
      return { key, size: bytes.length, sha256: digest(bytes) };
    },
    async get(chunk) {
      if (!keyIsLocal(chunk.key)) {
        console.error(
          JSON.stringify({
            type: 'storage_scope_rejected',
            instanceId,
            key: chunk.key.slice(0, 100),
          }),
        );
        throw Object.assign(Error('附件存储范围无效'), { status: 503 });
      }
      const bytes = await downloadBytes(chunk.key, '附件读取失败');
      if (bytes.length !== chunk.size || digest(bytes) !== chunk.sha256)
        throw Object.assign(Error('附件完整性校验失败'), { status: 503 });
      return bytes;
    },
    async asset(key, metadata) {
      if (!/^native-assets\/[a-z0-9._-]+$/.test(key))
        throw Object.assign(Error('运行资源存储范围无效'), { status: 503 });
      const bytes = await downloadBytes(key, '平台运行资源读取失败');
      if (bytes.length !== metadata.size || digest(bytes) !== metadata.sha256)
        throw Object.assign(Error('平台运行资源完整性校验失败'), { status: 503 });
      return bytes;
    },
    async remove(keys) {
      if (keys.some((key) => !keyIsLocal(key))) throw Error('Invalid platform deletion scope');
      if (!keys.length) return;
      try {
        await removeObjects(keys);
      } catch {
        throw Object.assign(Error('平台临时附件清理失败'), { status: 503 });
      }
      for (const key of keys) {
        const removed = await client.from('publicity_native_objects').delete().eq('id', key);
        if (removed.error) throw Object.assign(Error('平台临时附件清理登记失败'), { status: 503 });
      }
    },
  };
}
