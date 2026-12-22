import { body } from '../http-body.mjs';
import { semesterRange } from '../../web/semester.js';
import { id, now, record, transaction } from '../store.mjs';
import { canManageTask, requireTaskOwnerOrMinister } from '../permissions.mjs';
import { fail, link, str } from '../validation.mjs';
import { requireMinister } from '../permissions.mjs';

const uuid = /^[a-f0-9-]{36}$/;
const categories = ['推文', '新闻稿', '海报', '摄影', '其他'];
const activityTypes = ['德', '智', '体', '美', '劳', '其他'];
const oldCategories = ['视频'];
const oldActivityTypes = ['迎新', '科普', '节庆', '日常'];

export function createShowcaseRoutes({ db, get, all, run, materialIndexJobs }) {
  return async function showcase({ req, path, method, user, requestUrl }) {
    if (path === '/api/showcase' && method === 'GET') {
      const params = requestUrl.searchParams;
      const limit = Number(params.get('limit') || 24);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) fail(400, '每页数量须为 1–50');
      const query = (params.get('q') || '').trim();
      if (query.length > 100) fail(400, '搜索词过长');
      const semester = params.get('semester') || '';
      if (semester && !/^20\d{2}-(spring|autumn)$/.test(semester)) fail(400, '学期格式无效');
      const category = params.get('category') || '';
      if (category && ![...categories, ...oldCategories].includes(category))
        fail(400, '作品类型无效');
      const activity = params.get('activity') || '';
      if (activity && ![...activityTypes, ...oldActivityTypes].includes(activity))
        fail(400, '活动类型无效');
      const tag = (params.get('tag') || '').trim();
      if (tag.length > 20) fail(400, '标签过长');
      const clauses = ["r.decision='approved'"];
      const values = [];
      if (category) {
        clauses.push('p.category=?');
        values.push(category);
      }
      if (activity) {
        clauses.push('p.activity_type=?');
        values.push(activity);
      }
      if (tag) {
        clauses.push("EXISTS (SELECT 1 FROM json_each(COALESCE(p.tags_json,'[]')) WHERE value=?)");
        values.push(tag);
      }
      if (params.get('favorites') === '1') {
        clauses.push(
          'EXISTS (SELECT 1 FROM showcase_favorites sf WHERE sf.submission_id=x.id AND sf.user_id=?)',
        );
        values.push(user.id);
      }
      if (query) {
        clauses.push(
          '(instr(lower(t.title),lower(?))>0 OR instr(lower(s.name),lower(?))>0 OR instr(lower(u.name),lower(?))>0 OR instr(lower(u.nickname),lower(?))>0)',
        );
        values.push(query, query, query, query);
      }
      if (semester) {
        const { from: start, to: end } = semesterRange(semester);
        clauses.push('r.created_at>=? AND r.created_at<?');
        values.push(
          new Date(`${start}T00:00:00+08:00`).toISOString(),
          new Date(`${end}T00:00:00+08:00`).toISOString(),
        );
      }
      if (params.get('featured') === '1') clauses.push('COALESCE(p.featured,0)=1');
      const cursor = params.get('cursor');
      if (cursor) {
        const [date, cursorId, extra] = cursor.split('|');
        if (extra || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(date || '') || !uuid.test(cursorId || ''))
          fail(400, '成果游标无效');
        clauses.push('(r.created_at<? OR (r.created_at=? AND x.id<?))');
        values.push(date, date, cursorId);
      }
      const rows = all(
        `SELECT x.id AS submissionId,x.version,x.note AS submissionNote,x.link,
        t.id AS taskId,t.title AS taskTitle,t.created_by AS createdBy,s.name AS slotName,
        u.name,u.nickname,r.created_at AS approvedAt,
        p.channel,p.url AS publishedUrl,p.published_at AS publishedAt,p.note AS publicationNote,
        p.category,p.activity_type AS activityType,p.tags_json AS tagsJson,p.source_credit AS sourceCredit,p.use_scope AS useScope,
        EXISTS(SELECT 1 FROM showcase_favorites sf WHERE sf.submission_id=x.id AND sf.user_id=?) AS favorite,
        (SELECT m.id FROM work_materials m WHERE m.source_submission_id=x.id) AS promotedMaterialId,
        COALESCE(p.featured,0) AS featured
        FROM submissions x JOIN reviews r ON r.submission_id=x.id
        JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id
        JOIN tasks t ON t.id=s.task_id JOIN users u ON u.id=c.user_id
        LEFT JOIN published_works p ON p.submission_id=x.id
        WHERE ${clauses.join(' AND ')} ORDER BY r.created_at DESC,x.id DESC LIMIT ?`,
        user.id,
        ...values,
        limit + 1,
      );
      const items = rows.slice(0, limit);
      const attachments = items.length
        ? all(
            `SELECT sa.submission_id AS submissionId,a.id,a.original_name,a.mime,a.size
         FROM submission_attachments sa JOIN attachments a ON a.id=sa.attachment_id
         WHERE sa.submission_id IN (${items.map(() => '?').join(',')}) ORDER BY sa.position`,
            ...items.map((item) => item.submissionId),
          )
        : [];
      const bySubmission = new Map();
      for (const attachment of attachments) {
        if (!bySubmission.has(attachment.submissionId))
          bySubmission.set(attachment.submissionId, []);
        bySubmission.get(attachment.submissionId).push(attachment);
      }
      const last = items.at(-1);
      return {
        items: items.map((item) => ({
          ...item,
          tags: JSON.parse(item.tagsJson || '[]'),
          tagsJson: undefined,
          attachments: bySubmission.get(item.submissionId) || [],
          canManage: canManageTask(user, { created_by: item.createdBy }),
        })),
        nextCursor: rows.length > limit && last ? `${last.approvedAt}|${last.submissionId}` : null,
      };
    }
    const favoriteMatch = path.match(/^\/api\/showcase\/([a-f0-9-]{36})\/favorite$/);
    if (favoriteMatch && method === 'PUT') {
      const approved = get(
        `SELECT 1 FROM submissions x JOIN reviews r ON r.submission_id=x.id
        WHERE x.id=? AND r.decision='approved'`,
        favoriteMatch[1],
      );
      if (!approved) fail(404, '已验收成果不存在');
      const input = await body(req, 512);
      if (typeof input.favorite !== 'boolean') fail(400, '收藏状态无效');
      if (input.favorite)
        run(
          'INSERT OR IGNORE INTO showcase_favorites (user_id,submission_id,created_at) VALUES (?,?,?)',
          user.id,
          favoriteMatch[1],
          now(),
        );
      else
        run(
          'DELETE FROM showcase_favorites WHERE user_id=? AND submission_id=?',
          user.id,
          favoriteMatch[1],
        );
      return { favorite: input.favorite };
    }
    const promoteMatch = path.match(/^\/api\/showcase\/([a-f0-9-]{36})\/promote$/);
    if (promoteMatch && method === 'POST') {
      requireMinister(user);
      const source = get(
        `SELECT x.id,x.link,p.featured,t.id AS task_id,t.title
         FROM submissions x JOIN claims c ON c.id=x.claim_id
         JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
         JOIN reviews r ON r.submission_id=x.id AND r.decision='approved'
         JOIN published_works p ON p.submission_id=x.id WHERE x.id=?`,
        promoteMatch[1],
      );
      if (!source || !source.featured) fail(409, '请先将已验收成果标为优秀示例');
      const input = await body(req, 8192);
      const title = str(input.title, '示例标题', 80);
      const description = str(input.description, '优秀之处与使用说明', 4000);
      const audience = str(input.audience, '适用岗位', 100, true);
      const attachments = all(
        'SELECT attachment_id FROM submission_attachments WHERE submission_id=? ORDER BY position',
        source.id,
      );
      if (!source.link && !attachments.length) fail(400, '成果须有链接或附件才能转为工作资料');
      const result = transaction(db, () => {
        const actor = get('SELECT * FROM users WHERE id=?', user.id);
        if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
        requireMinister(actor);
        const old = get('SELECT id FROM work_materials WHERE source_submission_id=?', source.id);
        if (old) return { id: old.id, existing: true };
        const materialId = id();
        run(
          `INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at,audience,source_submission_id)
           VALUES (?,'example',?,?,?,?,?,?,?,?)`,
          materialId,
          title,
          description,
          source.link,
          actor.id,
          now(),
          now(),
          audience,
          source.id,
        );
        attachments.forEach((attachment, position) =>
          run(
            'INSERT INTO work_material_attachments VALUES (?,?,?)',
            materialId,
            attachment.attachment_id,
            position,
          ),
        );
        record(db, source.task_id, actor.id, '整理优秀成果', `${source.title} → ${title}`);
        return { id: materialId, existing: false };
      });
      // A retry must also repair an indexing failure after the material was saved.
      await materialIndexJobs?.run(result.id);
      return result;
    }
    const match = path.match(/^\/api\/showcase\/([^/]+)$/);
    if (!match || method !== 'PUT') return;
    if (!uuid.test(match[1])) fail(400, '成果版本无效');
    const item = get(
      `SELECT x.id,t.id AS taskId,t.title,t.created_by,r.decision
      FROM submissions x JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id
      JOIN tasks t ON t.id=s.task_id LEFT JOIN reviews r ON r.submission_id=x.id WHERE x.id=?`,
      match[1],
    );
    if (!item || item.decision !== 'approved') fail(404, '已验收成果不存在');
    const input = await body(req, 8192);
    const channel = str(input.channel, '发布渠道', 80, true);
    const url = link(input.url);
    const note = str(input.note, '发布备注', 500, true);
    const featured = input.featured === true || input.featured === 1 ? 1 : 0;
    const previous = get(
      'SELECT category,activity_type,tags_json,source_credit,use_scope FROM published_works WHERE submission_id=?',
      item.id,
    );
    const category =
      input.category === undefined
        ? previous?.category || ''
        : str(input.category, '作品类型', 20, true);
    if (
      category &&
      !categories.includes(category) &&
      !(category === previous?.category && oldCategories.includes(category))
    )
      fail(400, '作品类型无效');
    const activityType =
      input.activityType === undefined
        ? previous?.activity_type || ''
        : str(input.activityType, '活动类型', 20, true);
    if (
      activityType &&
      !activityTypes.includes(activityType) &&
      !(activityType === previous?.activity_type && oldActivityTypes.includes(activityType))
    )
      fail(400, '活动类型无效');
    const tags = input.tags === undefined ? JSON.parse(previous?.tags_json || '[]') : input.tags;
    if (
      !Array.isArray(tags) ||
      tags.length > 5 ||
      tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 20) ||
      new Set(tags.map((tag) => tag.trim())).size !== tags.length
    )
      fail(400, '标签最多 5 个，且不能重复');
    const sourceCredit =
      input.sourceCredit === undefined
        ? previous?.source_credit || ''
        : str(input.sourceCredit, '素材来源与署名', 200, true);
    const useScope =
      input.useScope === undefined
        ? previous?.use_scope || ''
        : str(input.useScope, '使用范围', 200, true);
    let publishedAt = null;
    if (input.publishedAt) {
      const date = Date.parse(input.publishedAt);
      if (!Number.isFinite(date)) fail(400, '发布时间无效');
      if (!channel || !url) fail(400, '填写发布时间时须提供发布渠道和链接');
      publishedAt = new Date(date).toISOString();
    }
    return transaction(db, () => {
      const currentItem = get(
        `SELECT x.id,t.id AS taskId,t.title,t.created_by,r.decision
         FROM submissions x JOIN claims c ON c.id=x.claim_id JOIN slots s ON s.id=c.slot_id
         JOIN tasks t ON t.id=s.task_id LEFT JOIN reviews r ON r.submission_id=x.id WHERE x.id=?`,
        item.id,
      );
      if (!currentItem || currentItem.decision !== 'approved') fail(404, '已验收成果不存在');
      const actor = get('SELECT * FROM users WHERE id=?', user.id);
      if (!actor || actor.status !== 'approved') fail(403, '账号已停用，请重新登录');
      requireTaskOwnerOrMinister({ created_by: currentItem.created_by }, actor);
      run(
        `INSERT INTO published_works (submission_id,channel,url,published_at,note,featured,updated_at,category,activity_type,tags_json,source_credit,use_scope)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(submission_id) DO UPDATE SET
        channel=excluded.channel,url=excluded.url,published_at=excluded.published_at,
        note=excluded.note,featured=excluded.featured,updated_at=excluded.updated_at,
        category=excluded.category,activity_type=excluded.activity_type,tags_json=excluded.tags_json,source_credit=excluded.source_credit,use_scope=excluded.use_scope`,
        currentItem.id,
        channel,
        url,
        publishedAt,
        note,
        featured,
        now(),
        category,
        activityType,
        JSON.stringify(tags.map((tag) => tag.trim())),
        sourceCredit,
        useScope,
      );
      record(
        db,
        currentItem.taskId,
        actor.id,
        '更新成果发布记录',
        `${currentItem.title}${channel ? ` · ${channel}` : ''}${featured ? ' · 优秀示例' : ''}`,
      );
      return { ok: true };
    });
  };
}
