import { context } from './context.mjs';
import { readFile } from './io.mjs';
import { createHash } from 'node:crypto';
// Canvas rendering happens in the browser before upload. A bounded, untrusted
// page-image packet accompanies the original PDF; it is never a permission source.
export async function renderScannedPdfPagesInWorker(
  path,
  imageLimit = 8,
  byteLimit = 20 * 1024 * 1024,
) {
  const { env, user } = context();
  const sha = createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
  const pages = (
    await env.DB.prepare(
      'SELECT page FROM sites_previews WHERE user_id=? AND source_sha=? AND page>0 AND expires>? ORDER BY page',
    )
      .bind(user.id, sha, Date.now())
      .all()
  ).results;
  const packet = await env.DB.prepare(
    'SELECT * FROM sites_pdf_packets WHERE user_id=? AND source_sha=? AND expires>?',
  )
    .bind(user.id, sha, Date.now())
    .first();
  const images = [];
  let bytes = 0;
  for (const page of pages) {
    const object = await env.BUCKET.get(`previews/${user.id}/${sha}/${page.page}`);
    if (!object) continue;
    const buffer = Buffer.from(await object.arrayBuffer());
    bytes += buffer.length;
    if (images.length < Math.min(imageLimit, 8) && bytes <= Math.min(byteLimit, 20 * 1024 * 1024))
      images.push({
        bytes: buffer,
        mime: 'image/jpeg',
        pageNumber: page.page,
        description: `第 ${page.page} 页扫描图`,
      });
  }
  return {
    images,
    omitted: Math.max(0, (packet?.scanned || pages.length) - images.length),
    totalPages: packet?.total_pages || pages.length,
    unexamined: packet ? Math.max(0, packet.total_pages - packet.inspected) : 0,
  };
}
