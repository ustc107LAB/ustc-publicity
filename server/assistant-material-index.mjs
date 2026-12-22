import { extname, join } from 'node:path';
import { id, now, transaction } from './store.mjs';
import { runDocumentWorker } from './document-worker.mjs';

const PARSABLE = new Set(['.pdf', '.docx', '.pptx', '.xlsx']);
const MAX_CHUNKS_PER_FILE = 300;
const MAX_INDEXED_CHARS = 250000;
const MAX_SHORT_TERMS = 12;
const CHUNK_OVERLAP_CHARS = 120;
const VECTOR_SIZE = 192;
const GENERIC_TERMS = new Set([
  '什么',
  '怎么',
  '如何',
  '一下',
  '可以',
  '帮我',
  '这个',
  '那个',
  '有关',
  '相关',
  '工作',
  '资料',
]);

function terms(value) {
  const normalized = String(value || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ');
  const result = new Set(normalized.match(/[a-z0-9]{2,}/g) || []);
  for (const sequence of normalized.match(/[\p{Script=Han}]{2,}/gu) || []) {
    if (sequence.length <= 12) result.add(sequence);
    for (let index = 0; index < sequence.length - 1; index += 1)
      result.add(sequence.slice(index, index + 2));
  }
  GENERIC_TERMS.forEach((term) => result.delete(term));
  return [...result];
}

function hash(value) {
  let result = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16777619);
  }
  return result >>> 0;
}

function vector(value) {
  const normalized = String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
  const result = new Float64Array(VECTOR_SIZE);
  for (let index = 0; index < normalized.length - 1; index += 1) {
    const token = normalized.slice(index, index + (/[\x00-\xff]/.test(normalized[index]) ? 3 : 2));
    if (token.trim().length < 2) continue;
    result[hash(token) % VECTOR_SIZE] += 1;
  }
  let norm = 0;
  for (const value of result) norm += value * value;
  if (norm) for (let index = 0; index < result.length; index += 1) result[index] /= Math.sqrt(norm);
  return result;
}

function cosine(left, right) {
  let score = 0;
  for (let index = 0; index < left.length; index += 1) score += left[index] * right[index];
  return score;
}

function keywordScore(content, queryTerms) {
  const normalized = content.toLowerCase();
  return queryTerms.reduce((score, term) => score + (normalized.includes(term) ? 1 : 0), 0);
}

// BM25-style IDF over the current chunk corpus; rare terms weigh more.
function termIdf(normalizedChunks, queryTerms) {
  const total = Math.max(1, normalizedChunks.length);
  const weights = new Map();
  for (const term of queryTerms) {
    let matches = 0;
    for (const text of normalizedChunks) if (text.includes(term)) matches += 1;
    weights.set(term, Math.log(1 + (total - matches + 0.5) / (matches + 0.5)));
  }
  return weights;
}

function weightedKeywordScore(normalized, queryTerms, idf) {
  let score = 0;
  for (const term of queryTerms) {
    if (!normalized.includes(term)) continue;
    const occurrences = normalized.split(term).length - 1;
    score += (idf.get(term) ?? 1) * (occurrences / (occurrences + 1.2));
  }
  return score;
}

function statusError(error) {
  const code = String(error?.code || error?.name || 'PARSE_FAILED');
  if (/PASSWORD/i.test(code)) return '文件受密码保护，暂时无法建立索引';
  if (/abort|timeout/i.test(code)) return '文件解析超时';
  return '无法解析该文件的文字内容';
}

export async function parseInWorker(path, extension, options = {}) {
  const message = await runDocumentWorker(
    new URL('./assistant-material-worker.mjs', import.meta.url),
    { path, extension },
    { timeoutMs: 35000, timeoutMessage: '文件解析超时', timeoutCode: 'PARSE_TIMEOUT', ...options },
  );
  return message.chunks || [];
}

async function indexFile(database, uploadDir, file, force = false) {
  const existing = database.get(
    'SELECT sha256,status FROM assistant_material_files WHERE attachment_id=?',
    file.attachment_id,
  );
  if (!force && existing?.sha256 === file.sha256) return existing.status;
  const extension = extname(file.original_name).toLowerCase();
  if (!PARSABLE.has(extension)) {
    transaction(database.db, () => {
      database.run(
        'DELETE FROM assistant_material_chunks WHERE attachment_id=?',
        file.attachment_id,
      );
      database.run(
        `INSERT INTO assistant_material_files
          (attachment_id,material_id,sha256,status,error,indexed_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(attachment_id) DO UPDATE SET material_id=excluded.material_id,
          sha256=excluded.sha256,status=excluded.status,error=excluded.error,indexed_at=excluded.indexed_at`,
        file.attachment_id,
        file.material_id,
        file.sha256,
        'unsupported',
        '图片和扫描件暂不进行 OCR',
        now(),
      );
    });
    return 'unsupported';
  }

  try {
    const generated = await parseInWorker(join(uploadDir, file.stored_name), extension);
    let characters = 0;
    const chunks = generated
      .filter((chunk) => chunk.content)
      .filter((chunk) => {
        characters += chunk.content.length;
        return characters <= MAX_INDEXED_CHARS;
      })
      .slice(0, MAX_CHUNKS_PER_FILE)
      // Carry the tail of the previous chunk forward so sentences split across
      // chunk boundaries remain retrievable.
      .map((chunk, index, list) =>
        index === 0
          ? chunk
          : {
              ...chunk,
              content: `${list[index - 1].content.slice(-CHUNK_OVERLAP_CHARS)} ${chunk.content}`,
            },
      );
    if (!chunks.length) throw Error('NO_TEXT');
    transaction(database.db, () => {
      database.run(
        'DELETE FROM assistant_material_chunks WHERE attachment_id=?',
        file.attachment_id,
      );
      for (const chunk of chunks)
        database.run(
          `INSERT INTO assistant_material_chunks
            (id,material_id,attachment_id,source_name,location,content,created_at)
           VALUES (?,?,?,?,?,?,?)`,
          id(),
          file.material_id,
          file.attachment_id,
          file.original_name,
          chunk.location,
          chunk.content,
          now(),
        );
      database.run(
        `INSERT INTO assistant_material_files
          (attachment_id,material_id,sha256,status,error,indexed_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(attachment_id) DO UPDATE SET material_id=excluded.material_id,
          sha256=excluded.sha256,status=excluded.status,error=excluded.error,indexed_at=excluded.indexed_at`,
        file.attachment_id,
        file.material_id,
        file.sha256,
        'ready',
        '',
        now(),
      );
    });
    return 'ready';
  } catch (error) {
    transaction(database.db, () => {
      database.run(
        'DELETE FROM assistant_material_chunks WHERE attachment_id=?',
        file.attachment_id,
      );
      database.run(
        `INSERT INTO assistant_material_files
          (attachment_id,material_id,sha256,status,error,indexed_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(attachment_id) DO UPDATE SET material_id=excluded.material_id,
          sha256=excluded.sha256,status=excluded.status,error=excluded.error,indexed_at=excluded.indexed_at`,
        file.attachment_id,
        file.material_id,
        file.sha256,
        'failed',
        statusError(error),
        now(),
      );
    });
    return 'failed';
  }
}

// A removed attachment can stay in `attachments` when submissions or tasks still
// reference it, so delete any index rows whose material link is gone. Passing a
// material scopes the cleanup to that material; null cleans the whole store.
function pruneStaleMaterialIndex(database, materialId) {
  const scope = materialId || null;
  const stale = database.all(
    `SELECT 1 FROM assistant_material_chunks c
     WHERE (? IS NULL OR c.material_id=?)
       AND NOT EXISTS (
         SELECT 1 FROM work_material_attachments wma
         WHERE wma.work_material_id=c.material_id AND wma.attachment_id=c.attachment_id
       )
     UNION ALL
     SELECT 1 FROM assistant_material_files f
     WHERE (? IS NULL OR f.material_id=?)
       AND NOT EXISTS (
         SELECT 1 FROM work_material_attachments wma
         WHERE wma.work_material_id=f.material_id AND wma.attachment_id=f.attachment_id
       )
     LIMIT 1`,
    scope,
    scope,
    scope,
    scope,
  );
  if (!stale.length) return;
  transaction(database.db, () => {
    for (const table of ['assistant_material_chunks', 'assistant_material_files'])
      database.run(
        `DELETE FROM ${table}
         WHERE (? IS NULL OR material_id=?)
           AND NOT EXISTS (
             SELECT 1 FROM work_material_attachments wma
             WHERE wma.work_material_id=${table}.material_id
               AND wma.attachment_id=${table}.attachment_id
           )`,
        scope,
        scope,
      );
  });
}

export async function ensureMaterialIndexes(database, uploadDir, materialId, force = false) {
  pruneStaleMaterialIndex(database, materialId);
  const files = database.all(
    `SELECT wma.work_material_id AS material_id,a.id AS attachment_id,a.stored_name,
      a.original_name,a.sha256
     FROM work_material_attachments wma JOIN attachments a ON a.id=wma.attachment_id
     WHERE (? IS NULL OR wma.work_material_id=?) ORDER BY wma.work_material_id,wma.position`,
    materialId || null,
    materialId || null,
  );
  const statuses = [];
  for (const file of files)
    statuses.push({
      attachmentId: file.attachment_id,
      status: await indexFile(database, uploadDir, file, force),
    });
  return statuses;
}

export function retrieveIndexedMaterials(database, question, limit = 6) {
  const queryTerms = terms(question);
  const queryVector = vector(question);
  const materials = database.all(
    `SELECT m.id,m.category,m.title,m.description,m.link,m.updated_at,
      COALESCE((SELECT GROUP_CONCAT(a.original_name,'\n')
        FROM work_material_attachments wma JOIN attachments a ON a.id=wma.attachment_id
        WHERE wma.work_material_id=m.id),'') AS attachment_names
     FROM work_materials m ORDER BY m.updated_at DESC,m.id DESC`,
  );
  const ftsTerms = queryTerms
    .filter((term) => [...term].length >= 3)
    .slice(0, 12)
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(' OR ');
  const ftsChunks = ftsTerms
    ? database.all(
        `SELECT c.rowid,c.*,m.title,m.category,m.description,m.link,m.updated_at
         FROM assistant_material_chunks_fts f
         JOIN assistant_material_chunks c ON c.rowid=f.rowid
         JOIN work_materials m ON m.id=c.material_id
         JOIN work_material_attachments wma ON wma.work_material_id=c.material_id
           AND wma.attachment_id=c.attachment_id
         WHERE assistant_material_chunks_fts MATCH ?
         ORDER BY bm25(assistant_material_chunks_fts) LIMIT 120`,
        ftsTerms,
      )
    : [];
  // Short terms use their own indexed corpus; the candidate cap does not exclude
  // old documents before matching.
  const shortTerms = queryTerms.filter((term) => [...term].length === 2).slice(0, MAX_SHORT_TERMS);
  const shortMatch = shortTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ');
  const shortChunks = shortTerms.length
    ? database.all(
        `SELECT c.rowid,c.*,m.title,m.category,m.description,m.link,m.updated_at
         FROM assistant_material_bigrams_fts f
         JOIN assistant_material_chunks c ON c.rowid=f.rowid
         JOIN work_materials m ON m.id=c.material_id
         JOIN work_material_attachments wma ON wma.work_material_id=c.material_id
           AND wma.attachment_id=c.attachment_id
         WHERE assistant_material_bigrams_fts MATCH ?
         ORDER BY bm25(assistant_material_bigrams_fts),c.rowid LIMIT 120`,
        shortMatch,
      )
    : [];
  const chunks = [
    ...new Map([...ftsChunks, ...shortChunks].map((chunk) => [chunk.rowid, chunk])).values(),
  ];
  const chunkTexts = chunks.map((chunk) =>
    `${chunk.source_name} ${chunk.location} ${chunk.content}`.toLowerCase(),
  );
  const idf = termIdf(chunkTexts, queryTerms);
  const candidates = [];
  for (const [index, chunk] of chunks.entries()) {
    const lexical = weightedKeywordScore(chunkTexts[index], queryTerms, idf);
    const semantic = cosine(queryVector, vector(chunk.content));
    const title = keywordScore(chunk.title, queryTerms);
    const score = lexical * 5 + title * 8 + semantic * 12;
    if (lexical > 0 || title > 0 || score > 1.5) candidates.push({ ...chunk, score });
  }
  candidates.sort((left, right) => right.score - left.score || left.rowid - right.rowid);
  const selected = candidates.slice(0, limit);
  const byMaterial = new Map();
  for (const material of materials) {
    const titleScore = keywordScore(material.title, queryTerms) * 8;
    const descriptionScore = keywordScore(material.description, queryTerms) * 3;
    const semantic = cosine(queryVector, vector(`${material.title} ${material.description}`)) * 8;
    const materialChunks = selected.filter((chunk) => chunk.material_id === material.id);
    const score = titleScore + descriptionScore + semantic + (materialChunks[0]?.score || 0);
    if (score <= 1.5 && materialChunks.length === 0) continue;
    byMaterial.set(material.id, {
      id: material.id,
      category: material.category,
      title: material.title,
      description: material.description.slice(0, 1800),
      link: material.link.slice(0, 500),
      attachments: material.attachment_names
        ? material.attachment_names.split('\n').slice(0, 5)
        : [],
      updatedAt: material.updated_at,
      score,
      excerpts: materialChunks.map((chunk) => ({
        id: chunk.id,
        attachmentId: chunk.attachment_id,
        sourceName: chunk.source_name,
        location: chunk.location,
        content: chunk.content.slice(0, 1800),
      })),
    });
  }
  return [...byMaterial.values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, 3)
    .map(({ score, ...material }) => material);
}

export function materialIndexStatus(database) {
  return database.all(
    `SELECT f.attachment_id AS attachmentId,f.material_id AS materialId,a.original_name AS name,
      f.status,f.error,f.indexed_at AS indexedAt,
      (SELECT COUNT(*) FROM assistant_material_chunks c
        WHERE c.material_id=f.material_id AND c.attachment_id=f.attachment_id) AS chunks
     FROM assistant_material_files f JOIN attachments a ON a.id=f.attachment_id
     JOIN work_material_attachments wma ON wma.work_material_id=f.material_id
       AND wma.attachment_id=f.attachment_id
     ORDER BY f.indexed_at DESC`,
  );
}
