import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { id, now, transaction } from './store.mjs';
import { body, isMultipart, multipart } from './http-body.mjs';
import { MAX_ATTACHMENT_BYTES, MAX_MULTIPART_UPLOAD_BYTES } from './attachments.mjs';
import { MAX_STORED_MESSAGES } from './assistant-conversations.mjs';
import { beginNdjsonStream, writeNdjsonEvent } from './assistant-stream.mjs';
import { exportWorkDocumentInWorker } from './assistant-document-export.mjs';
import { writingCatalog, writingMaterials } from './assistant-writing-materials.mjs';
import {
  workModelOptions,
  writingInstructions,
  prepareWritingMetadata,
} from './assistant-writing.mjs';
import {
  chatDocumentImages,
  chatMessageContent,
  prepareChatAttachments,
  providerPayloadWithImages,
} from './assistant-chat-attachments.mjs';
import { fail, str } from './validation.mjs';
import {
  assertPublicProvider,
  fetchProvider,
  providerJson,
  completionText,
  estimatedTokens,
  usageFrom,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from './assistant-provider.mjs';
import {
  executeWorkProposal,
  parseWorkPlan,
  prepareWorkDocument,
  prepareWorkProposal,
  workInstructions,
  workPlanningContext,
  workSnapshot,
} from './assistant-work-plans.mjs';

const UUID = /^[a-f0-9-]{36}$/i;
const WRITING_REQUEST =
  /新闻稿|推文|公众号|报道|文稿|撰文|写作|稿件|文章|排版|字号|字体|行距|缩进|页边距|\b(?:docx|word|pdf)\b/i;
const TASK_CONTEXT_REQUEST = /任务|岗位|成果|认领|审核/;
const PROPOSAL_MINUTES = 15;
const ACTION_LABELS = {
  create: '发布任务',
  edit: '修改任务',
  claim: '接取岗位',
  submit: '提交成果',
  review: '审核成果',
};

export function recoverInterruptedWorkProposals({ run }) {
  // Never retry an interrupted write: it may have committed before the crash.
  return run(
    "UPDATE assistant_work_proposals SET status='failed',completed_at=?,result_json=? WHERE status='executing'",
    now(),
    JSON.stringify({
      error: '服务重启中断了操作确认，请先查看任务或成果的实际状态，再决定是否重新生成方案。',
    }),
  ).changes;
}

function proposalData(row) {
  try {
    const request = JSON.parse(row.request_json);
    const snapshot = JSON.parse(row.snapshot_json);
    const result = row.result_json ? JSON.parse(row.result_json) : null;
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      !snapshot?.operation?.path ||
      !snapshot.state ||
      (result && typeof result !== 'object')
    )
      throw Error('invalid');
    return { request, snapshot, result };
  } catch {
    fail(409, '操作方案数据已损坏，请重新生成；此方案不会执行');
  }
}

function publicProposal(row) {
  if (!row) return null;
  let data;
  try {
    data = proposalData(row);
  } catch {
    return {
      id: row.id,
      action: row.action,
      label: ACTION_LABELS[row.action],
      preview: '操作方案数据已损坏，请重新生成；此方案不会执行',
      status: 'failed',
      checklist: [],
      targetHref: '',
      result: null,
    };
  }
  const { request, snapshot, result } = data;
  return {
    id: row.id,
    action: row.action,
    label: ACTION_LABELS[row.action],
    preview: row.preview,
    status:
      row.status === 'pending' && Date.parse(row.expires_at) <= Date.now() ? 'expired' : row.status,
    expiresAt: row.expires_at,
    checklist: row.action === 'submit' ? request.checklistDone || [] : [],
    targetHref: snapshot.operation.targetHref || '',
    result,
  };
}

export function createAssistantWorkRoutes({
  db,
  get,
  all,
  run,
  conversations,
  attachmentService,
  uploadDir,
  providerFor,
  browserFor,
  browserBase,
  browserRelay,
  fetchImpl,
  dnsLookup,
  allowedProviderHosts,
  requestTimeoutMs,
  rateLimit,
  acquireInflight,
  releaseInflight,
  hasInflight,
  reserveSharedBudget,
  releaseSharedBudget,
  taskRoutes,
  personalUsageFor,
  sharedUsageForToday,
}) {
  const database = { db, get, all, run };
  const effectiveTimeoutMs =
    Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? Math.min(requestTimeoutMs, 600000)
      : DEFAULT_REQUEST_TIMEOUT_MS;
  const { conversationFor, conversationContext, preferencesFor } = conversations;

  async function readWorkInput(req) {
    if (!isMultipart(req)) return { input: await body(req, 16 * 1024), uploaded: [] };
    const parsed = await multipart(req, {
      uploadDir,
      maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
      maxFileBytes: MAX_ATTACHMENT_BYTES,
      maxFields: 1,
      maxFieldBytes: 16 * 1024,
    });
    try {
      if (typeof parsed.fields.payload !== 'string') fail(400, '操作请求格式无效');
      const input = JSON.parse(parsed.fields.payload);
      if (!input || typeof input !== 'object' || Array.isArray(input))
        fail(400, '操作请求格式无效');
      return { input, uploaded: parsed.files };
    } catch (error) {
      await attachmentService.removeIncomingUploads(parsed.files);
      if (error.status) throw error;
      fail(400, '操作请求格式无效');
    }
  }

  function savedAttachmentOptions(userId, conversationId) {
    return all(
      `SELECT a.id,a.original_name AS name,a.mime FROM assistant_message_attachments ma
       JOIN assistant_messages m ON m.id=ma.message_id
       JOIN attachments a ON a.id=ma.attachment_id
       WHERE m.user_id=? AND m.conversation_id=?
       ORDER BY m.rowid DESC,ma.position LIMIT 30`,
      userId,
      conversationId,
    ).map((file) => ({ ref: `saved:${file.id}`, name: file.name, mime: file.mime, id: file.id }));
  }

  async function attachmentInputs(userId, conversationId, attachmentIds) {
    if (!attachmentIds?.length) return [];
    if (attachmentIds.length > 5 || new Set(attachmentIds).size !== attachmentIds.length)
      fail(400, '附件选择无效');
    const files = [];
    for (const attachmentId of attachmentIds) {
      if (typeof attachmentId !== 'string' || !UUID.test(attachmentId)) fail(400, '附件编号无效');
      const file = get(
        `SELECT a.* FROM assistant_message_attachments ma
         JOIN assistant_messages m ON m.id=ma.message_id
         JOIN attachments a ON a.id=ma.attachment_id
         WHERE a.id=? AND m.user_id=? AND m.conversation_id=?`,
        attachmentId,
        userId,
        conversationId,
      );
      if (!file) fail(409, '附件已不存在，请重新生成操作方案');
      let bytes;
      try {
        bytes = await readFile(join(uploadDir, file.stored_name));
      } catch {
        fail(409, '附件文件已不存在，请重新上传');
      }
      if (
        bytes.length !== file.size ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      )
        fail(409, '附件文件已变化，请重新上传');
      files.push({ name: file.original_name, type: file.mime, bytes });
    }
    return files;
  }

  async function documentImageInputs(document, uploaded, documentImages, userId, conversationId) {
    return Promise.all(
      document.images.map(async (image) => {
        if (image.documentImageIndex !== undefined) {
          const source = documentImages[image.documentImageIndex];
          if (!source) fail(400, '本轮文档配图已不可用，请重新上传文档');
          return {
            name: image.name,
            caption: image.caption,
            afterSection: image.afterSection,
            bytes: source.bytes,
          };
        }
        const saved = image.id ? await attachmentInputs(userId, conversationId, [image.id]) : null;
        const bytes = saved
          ? saved[0].bytes
          : await readFile(uploaded[Number(image.ref.slice(7))].tempPath);
        return {
          name: image.name,
          caption: image.caption,
          afterSection: image.afterSection,
          bytes,
        };
      }),
    );
  }

  function proposalsForConversation(userId, conversationId) {
    return new Map(
      all(
        'SELECT * FROM assistant_work_proposals WHERE user_id=? AND conversation_id=?',
        userId,
        conversationId,
      ).map((row) => [row.message_id, publicProposal(row)]),
    );
  }

  function decorateMessages(userId, conversationId, messages) {
    const proposals = proposalsForConversation(userId, conversationId);
    return messages.map((message) => ({ ...message, proposal: proposals.get(message.id) || null }));
  }

  async function route({ path, method, req, res, user }) {
    const modeMatch = path.match(/^\/api\/assistant\/conversations\/([a-f0-9-]{36})\/mode$/i);
    if (modeMatch && method === 'PUT') {
      const conversation = conversationFor(user.id, modeMatch[1]);
      const input = await body(req, 1024);
      if (!['chat', 'work'].includes(input.mode)) fail(400, '小宣模式无效');
      if (input.mode === conversation.operationMode) return { mode: input.mode };
      if (hasInflight(user.id)) fail(409, '小宣正在回答，请等待本轮结束');
      const updated = run(
        `UPDATE assistant_conversations SET operation_mode=? WHERE id=? AND user_id=?
         AND NOT EXISTS (SELECT 1 FROM assistant_messages WHERE conversation_id=?)`,
        input.mode,
        conversation.id,
        user.id,
        conversation.id,
      );
      if (!updated.changes) fail(409, '对话已开始，请开启新对话后切换模式');
      return { mode: input.mode };
    }

    const proposalMatch = path.match(
      /^\/api\/assistant\/work\/proposals\/([a-f0-9-]{36})\/(confirm|reject)$/i,
    );
    if (proposalMatch && method === 'POST') {
      // Confirming used to bypass both the per-minute rate limit and the in-flight cap
      // that /chat and /work/plan enforce, so concurrent confirms multiplied the peak
      // memory of the attachment round-trip. Both guards now apply here too.
      rateLimit(user.id);
      const row = get(
        'SELECT * FROM assistant_work_proposals WHERE id=? AND user_id=?',
        proposalMatch[1],
        user.id,
      );
      if (!row) fail(404, '待确认操作不存在');
      if (proposalMatch[2] === 'reject') {
        if (row.status !== 'pending') fail(409, '此操作已处理');
        const rejected = run(
          "UPDATE assistant_work_proposals SET status='rejected',completed_at=? WHERE id=? AND status='pending'",
          now(),
          row.id,
        );
        if (rejected.changes !== 1) fail(409, '操作正在处理或已取消，请刷新查看结果');
        return {
          proposal: publicProposal(
            get('SELECT * FROM assistant_work_proposals WHERE id=?', row.id),
          ),
        };
      }
      const saved = proposalData(row);
      if (row.status === 'executed') return { proposal: publicProposal(row) };
      if (row.status !== 'pending' || Date.parse(row.expires_at) <= Date.now())
        fail(409, '操作已失效，请重新向小宣说明');
      const input = await body(req, 1024);
      const { request, snapshot: savedData } = saved;
      if (
        row.action === 'submit' &&
        request.checklistDone?.length &&
        input.checklistConfirmed !== true
      )
        fail(400, '请先亲自确认交付清单全部完成');
      const proposal = { action: row.action, ...savedData.operation, request };
      const savedSnapshot = savedData.state;
      let currentSnapshot;
      try {
        currentSnapshot = workSnapshot(database, user, proposal);
      } catch (error) {
        run(
          "UPDATE assistant_work_proposals SET status='failed',completed_at=? WHERE id=? AND status='pending'",
          now(),
          row.id,
        );
        throw error;
      }
      if (JSON.stringify(currentSnapshot) !== JSON.stringify(savedSnapshot)) {
        run(
          "UPDATE assistant_work_proposals SET status='failed',completed_at=? WHERE id=? AND status='pending'",
          now(),
          row.id,
        );
        fail(409, '任务或成果已变化，请重新生成操作方案');
      }
      proposal.request.attachments = await attachmentInputs(
        user.id,
        row.conversation_id,
        proposal.attachmentIds || [],
      );
      // Held only across the execution itself; the CAS below decides who runs it.
      acquireInflight(user.id);
      const locked = run(
        "UPDATE assistant_work_proposals SET status='executing' WHERE id=? AND user_id=? AND status='pending'",
        row.id,
        user.id,
      );
      if (locked.changes !== 1) {
        releaseInflight(user.id);
        fail(409, '操作正在处理，请稍后查看结果');
      }
      try {
        const result = await executeWorkProposal(taskRoutes, user, proposal, () => {
          // Task routes invoke this inside the write transaction, after all file I/O.
          const current = get(
            'SELECT * FROM assistant_work_proposals WHERE id=? AND user_id=?',
            row.id,
            user.id,
          );
          if (
            !current ||
            current.status !== 'executing' ||
            Date.parse(current.expires_at) <= Date.now()
          )
            fail(409, '操作已失效，请重新向小宣说明');
          if (
            JSON.stringify(workSnapshot(database, user, proposal)) !== JSON.stringify(savedSnapshot)
          )
            fail(409, '任务或成果已变化，请重新生成操作方案');
          for (const attachmentId of proposal.attachmentIds || []) {
            if (
              !get(
                `SELECT 1 FROM assistant_message_attachments ma JOIN assistant_messages m ON m.id=ma.message_id
               WHERE ma.attachment_id=? AND m.user_id=? AND m.conversation_id=?`,
                attachmentId,
                user.id,
                row.conversation_id,
              )
            )
              fail(409, '附件已不存在，请重新生成操作方案');
          }
        });
        const taskId =
          result?.id && ['create', 'edit'].includes(row.action)
            ? result.id
            : row.action === 'claim'
              ? get('SELECT task_id FROM slots WHERE id=?', proposal.path.split('/')[3])?.task_id
              : get(
                  'SELECT s.task_id FROM claims c JOIN slots s ON s.id=c.slot_id WHERE c.id=?',
                  proposal.path.split('/')[3],
                )?.task_id;
        const outcome = { ...result, href: taskId ? `#task/${taskId}` : '#mine' };
        run(
          "UPDATE assistant_work_proposals SET status='executed',completed_at=?,result_json=? WHERE id=? AND status='executing'",
          now(),
          JSON.stringify(outcome),
          row.id,
        );
      } catch (error) {
        run(
          "UPDATE assistant_work_proposals SET status='failed',completed_at=? WHERE id=? AND status='executing'",
          now(),
          row.id,
        );
        throw error;
      } finally {
        releaseInflight(user.id);
      }
      return {
        proposal: publicProposal(get('SELECT * FROM assistant_work_proposals WHERE id=?', row.id)),
      };
    }

    if (path !== '/api/assistant/work/plan' || method !== 'POST') return;
    const { input, uploaded } = await readWorkInput(req);
    try {
      const question = str(input.question, '操作说明', 800);
      if (!input.conversationId || !UUID.test(input.conversationId)) fail(400, '对话编号无效');
      const conversation = conversationFor(user.id, input.conversationId);
      if (conversation.operationMode !== 'work')
        fail(409, '此对话属于 Chat 模式，请在 Work 模式开启新对话');
      const preferences = preferencesFor(user.id);
      const browserProvider = input.transport === 'browser';
      if (input.transport !== undefined && !['browser', 'server'].includes(input.transport))
        fail(400, '请求方式无效');
      const browserConfig = browserFor(user.id);
      if (browserProvider) {
        if (!browserConfig?.enabled || input.browserRevision !== browserConfig.revision)
          fail(409, '账号的直连配置已变更，请刷新后重试');
        browserBase(browserConfig.base_url);
      } else if (browserConfig?.enabled) fail(409, '账号已启用本机直连，请刷新后重试');
      const provider = browserProvider
        ? { model: browserConfig.model, personal: true, source: 'personal' }
        : providerFor(user.id);
      if (provider.personal && !browserProvider)
        await assertPublicProvider(provider.endpoint, dnsLookup, allowedProviderHosts);
      const writingRequest = WRITING_REQUEST.test(question);
      const needsTaskContext =
        !writingRequest || TASK_CONTEXT_REQUEST.test(question) || Boolean(input.context?.taskId);
      const context =
        preferences.shareLiveData && needsTaskContext
          ? workPlanningContext(database, user, input.context || {})
          : '本轮没有发送实时任务数据；没有足够信息时只能写文稿或询问用户，不能猜测任务目标。';
      let catalog = preferences.shareMaterials ? writingCatalog(database) : [];
      let formatGuides = [];
      let materialSelection;
      const history = preferences.shareHistory
        ? conversationContext(user.id, conversation.id, true).history.slice(-6)
        : [];
      const savedOptions = preferences.shareHistory
        ? savedAttachmentOptions(user.id, conversation.id)
        : [];
      let messages;
      rateLimit(user.id);
      acquireInflight(user.id);
      const modelUsage = { prompt: 0, completion: 0 };
      let modelCalls = 0;
      let reasoningReported = false;
      const modelStartedAt = Date.now();
      let started = false;
      const emit = async (event) => {
        if (!started) {
          started = beginNdjsonStream(res);
        }
        return writeNdjsonEvent(res, event, {
          signal: event.type === 'error' ? undefined : controller.signal,
        });
      };
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        Math.min(effectiveTimeoutMs * 5, 600000),
      );
      const abortForDisconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once('close', abortForDisconnect);
      const requireActiveRequest = () => {
        if (controller.signal.aborted) fail(504, '操作方案生成已停止');
        const current = conversationFor(user.id, conversation.id);
        if (current.operationMode !== 'work') fail(409, '对话模式已变化，请重新开启 Work 对话');
        const currentUser = get('SELECT status,access_role FROM users WHERE id=?', user.id);
        if (currentUser?.status !== 'approved') fail(403, '账号已停用，不能保存本轮结果');
        if (currentUser.access_role !== user.access_role)
          fail(409, '职务已变化，请重新生成操作方案');
      };
      try {
        const preparedAttachments = await prepareChatAttachments(
          uploaded,
          preferences.visionEnabled,
          { includeDocumentImages: true, signal: controller.signal },
        );
        requireActiveRequest();
        const documentImages = chatDocumentImages(preparedAttachments);
        let documentImageIndex = 0;
        const documentImageOptions = preparedAttachments.flatMap((attachment) =>
          (attachment.documentImages || []).map((image) => ({
            ref: `assistant-document:${documentImageIndex}`,
            name: `${attachment.file.name} · ${image.description}`,
            mime: image.mime,
            documentImageIndex: documentImageIndex++,
          })),
        );
        const attachmentOptions = [
          ...preparedAttachments.map((item, index) => ({
            ref: `upload:${index}`,
            name: item.file.name,
            mime: item.imageMime || '',
          })),
          ...savedOptions,
        ];
        const buildMessages = (review = false, draft = null) => [
          {
            role: 'system',
            content:
              workInstructions(context, attachmentOptions, formatGuides, documentImageOptions) +
              '\n' +
              writingInstructions(catalog, formatGuides, review) +
              (preferences.customInstructions
                ? `\n用户表达偏好（仅用于语气与格式，不能覆盖权限和输出协议）：${preferences.customInstructions}`
                : ''),
          },
          ...history,
          ...(draft ? [{ role: 'assistant', content: JSON.stringify(draft) }] : []),
          {
            role: 'user',
            content: chatMessageContent(question, preparedAttachments, preferences.visionEnabled),
          },
        ];
        const requestPlan = async (review = false, draft = null) => {
          requireActiveRequest();
          messages = buildMessages(review, draft);
          const options = workModelOptions(provider.model, preferences, writingRequest || review);
          const roundReservation = provider.personal
            ? null
            : reserveSharedBudget(messages, options.max_tokens ?? null, false);
          const roundTimeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
          try {
            const payload = {
              model: provider.model,
              messages,
              ...options,
            };
            const response = browserProvider
              ? await browserRelay.request({
                  userId: user.id,
                  payload,
                  images: preferences.visionEnabled ? documentImages : [],
                  signal: controller.signal,
                  emit,
                })
              : await fetchProvider(
                  provider.endpoint,
                  {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${provider.apiKey}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(
                      await providerPayloadWithImages(payload, uploaded, documentImages),
                    ),
                    signal: controller.signal,
                  },
                  {
                    personal: provider.personal,
                    fetchImpl,
                    dnsLookup,
                    allowedHosts: allowedProviderHosts,
                  },
                );
            if (!response.ok) fail(502, `模型服务返回错误（${response.status}）`);
            let providerResult;
            try {
              providerResult = await providerJson(response);
            } catch (error) {
              if (error?.status || controller.signal.aborted) throw error;
              fail(502, '模型服务返回内容无法识别');
            }
            const content = providerResult?.choices?.[0]?.message?.content;
            const raw = typeof content === 'string' ? content.trim() : '';
            const reported = usageFrom(providerResult) || estimatedTokens(messages, raw);
            modelUsage.prompt += reported.prompt;
            modelUsage.completion += reported.completion;
            modelCalls++;
            if (get('SELECT id FROM users WHERE id=?', user.id))
              run(
                'INSERT INTO assistant_usage (id,user_id,conversation_id,model,prompt_tokens,completion_tokens,total_tokens,status,provider_source,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
                id(),
                user.id,
                get(
                  'SELECT id FROM assistant_conversations WHERE id=? AND user_id=?',
                  conversation.id,
                  user.id,
                )?.id || null,
                provider.model,
                reported.prompt,
                reported.completion,
                reported.prompt + reported.completion,
                'completed',
                provider.source,
                now(),
              );
            reasoningReported ||= Boolean(providerResult?.choices?.[0]?.message?.reasoning_content);
            requireActiveRequest();
            if (providerResult?.choices?.[0]?.finish_reason === 'length')
              fail(
                502,
                '模型输出达到长度上限，文稿未完整生成；请选择不限长度或调整模型输出限制后重试',
              );
            return parseWorkPlan(completionText(providerResult));
          } finally {
            clearTimeout(roundTimeout);
            if (roundReservation) releaseSharedBudget(roundReservation);
          }
        };
        let materialReads = 0;
        const readSelectedMaterials = async (ids) => {
          if (!Array.isArray(ids) || ids.length > 8 || ids.some((id) => typeof id !== 'string'))
            fail(502, '模型选择的工作资料编号无效');
          if (!preferences.shareMaterials) fail(403, '请先在模型设置中允许读取工作资料');
          catalog = writingCatalog(database);
          if (ids.some((id) => !catalog.some((item) => item.id === id)))
            fail(502, '模型引用了不在当前工作资料目录中的资料');
          if (++materialReads > 3)
            fail(502, '模型反复读取资料，未能确定格式要求，请补充资料名称后重试');
          await emit({ type: 'status', message: '正在实时读取工作资料中的写作与格式要求…' });
          materialSelection = await writingMaterials(
            database,
            uploadDir,
            [...new Set([...formatGuides.map((item) => item.id), ...ids])],
            controller.signal,
          );
          formatGuides = materialSelection.guides;
          requireActiveRequest();
        };
        await emit({ type: 'status', message: '正在核对资料与权限，整理文稿或待确认操作…' });
        let plan = await requestPlan();
        while (plan.kind === 'materials') {
          await readSelectedMaterials(plan.materialIds);
          plan = await requestPlan();
        }
        if (plan.kind === 'document') {
          if (preferences.shareMaterials) {
            catalog = writingCatalog(database);
            if (plan.data.formatSources?.length) {
              if (!Array.isArray(plan.data.formatSources)) fail(502, '模型选择的工作资料编号无效');
              const missing = plan.data.formatSources.filter(
                (id) => !formatGuides.some((guide) => guide.id === id),
              );
              if (missing.length) await readSelectedMaterials(missing);
              else materialSelection?.assertCurrent();
            }
          }
          const draft = plan;
          await emit({ type: 'status', message: '正在复核原始事实、文稿内容与资料中的排版要求…' });
          plan = await requestPlan(true, draft);
          while (plan.kind === 'materials') {
            await readSelectedMaterials(plan.materialIds);
            plan = await requestPlan(true, draft);
          }
          if (!['document', 'ask'].includes(plan.kind))
            fail(502, '文稿复核未返回完整文稿，已停止导出');
        }
        if (plan.kind === 'proposal' && !preferences.shareLiveData)
          fail(409, '任务操作需要在模型设置中允许发送当前账号可见的实时任务数据');
        const proposal =
          plan.kind === 'proposal'
            ? prepareWorkProposal(database, user, plan, attachmentOptions)
            : null;
        const writingMetadata =
          plan.kind === 'document' ? prepareWritingMetadata(plan.data, formatGuides) : null;
        const document =
          plan.kind === 'document'
            ? {
                ...prepareWorkDocument(plan, [...attachmentOptions, ...documentImageOptions]),
                layout: writingMetadata.layout,
              }
            : null;
        const snapshot = proposal ? workSnapshot(database, user, proposal) : null;
        if (document) materialSelection?.assertCurrent();
        const generatedExports = document
          ? await exportWorkDocumentInWorker(
              document,
              await documentImageInputs(
                document,
                uploaded,
                documentImages,
                user.id,
                conversation.id,
              ),
              { signal: controller.signal },
            )
          : [];
        requireActiveRequest();
        const answer = proposal
          ? `${proposal.preview}\n\n请核对以上内容，再选择“确认${proposal.label}”。操作在确认前不会执行。`
          : document
            ? [
                document.title,
                document.subtitle,
                document.byline,
                document.lead,
                ...document.sections.flatMap((section) => [section.heading, ...section.paragraphs]),
                ...document.images.map(
                  (image) => `配图：${image.name}${image.caption ? `（${image.caption}）` : ''}`,
                ),
                writingMetadata.formatSources.length
                  ? `格式依据：${writingMetadata.formatSources.map((source) => source.title).join('；')}（本轮实时读取）。`
                  : '采用通用版式：本轮未采用工作资料中的专用格式要求。',
                ...writingMetadata.reviewNotes.map((note) => `复核提醒：${note}`),
                ...(generatedExports.warnings || []).map((note) => `导出提醒：${note}`),
                '已完成文稿复核并生成 Word 和 PDF 草稿，请确认待核实事实后使用。',
              ]
                .filter(Boolean)
                .join('\n\n')
            : plan.message;
        const createdAt = now();
        const userMessageId = id();
        const assistantMessageId = id();
        const proposalId = proposal ? id() : null;
        const title = conversation.title === '新对话' ? question.slice(0, 40) : conversation.title;
        let prunedFiles = [];
        let generatedFiles = [];
        let storedFiles;
        try {
          if (generatedExports.length)
            generatedFiles = await attachmentService.stageStoredAttachments(generatedExports, user);
          requireActiveRequest();
          storedFiles = await attachmentService.withUploadedAttachments(uploaded, user, (files) => {
            transaction(db, () => {
              requireActiveRequest();
              if (document) materialSelection?.assertCurrent();
              for (const [messageId, role, content] of [
                [userMessageId, 'user', question],
                [assistantMessageId, 'assistant', answer],
              ])
                run(
                  'INSERT INTO assistant_messages (id,conversation_id,user_id,role,content,mode,created_at) VALUES (?,?,?,?,?,?,?)',
                  messageId,
                  conversation.id,
                  user.id,
                  role,
                  content,
                  'workspace',
                  createdAt,
                );
              attachmentService.persist([...files, ...generatedFiles]);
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
              generatedFiles.forEach((file, position) =>
                run(
                  `INSERT INTO assistant_message_attachments
             (message_id,attachment_id,position,context_text) VALUES (?,?,?,?)`,
                  assistantMessageId,
                  file.id,
                  position,
                  '',
                ),
              );
              if (proposal)
                run(
                  `INSERT INTO assistant_work_proposals
             (id,user_id,conversation_id,message_id,action,request_json,snapshot_json,preview,expires_at,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
                  proposalId,
                  user.id,
                  conversation.id,
                  assistantMessageId,
                  proposal.action,
                  JSON.stringify(proposal.request),
                  JSON.stringify({
                    operation: {
                      path: proposal.path,
                      method: proposal.method,
                      targetHref: proposal.targetHref,
                      attachmentIds: proposal.attachments.map((item) =>
                        item.ref.startsWith('upload:')
                          ? files[Number(item.ref.slice(7))].id
                          : item.id,
                      ),
                    },
                    state: snapshot,
                  }),
                  proposal.preview,
                  new Date(Date.now() + PROPOSAL_MINUTES * 60000).toISOString(),
                  createdAt,
                );
              run(
                "UPDATE assistant_conversations SET title=?,operation_mode='work',updated_at=? WHERE id=? AND user_id=?",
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
          await attachmentService.removeFiles(generatedFiles);
          throw error;
        }
        await attachmentService.removeFiles(prunedFiles);
        await emit({
          type: 'done',
          answer,
          messageId: assistantMessageId,
          userMessageId,
          attachments: storedFiles.map(({ id, originalName, mime, size }) => ({
            id,
            original_name: originalName,
            mime,
            size,
          })),
          assistantAttachments: generatedFiles.map(({ id, originalName, mime, size }) => ({
            id,
            original_name: originalName,
            mime,
            size,
          })),
          proposal: proposalId
            ? publicProposal(get('SELECT * FROM assistant_work_proposals WHERE id=?', proposalId))
            : null,
          operationMode: 'work',
          ...(document
            ? {
                writingReview: {
                  sources: writingMetadata.formatSources.map(({ id, title, updatedAt }) => ({
                    id,
                    title,
                    updatedAt,
                  })),
                  notes: [...writingMetadata.reviewNotes, ...(generatedExports.warnings || [])],
                  modelCalls,
                  elapsedMs: Date.now() - modelStartedAt,
                  reasoningReported,
                  totalTokens: modelUsage.prompt + modelUsage.completion,
                },
              }
            : {}),
          conversationTitle: title,
          usage: provider.personal ? personalUsageFor(user.id) : sharedUsageForToday(),
        });
        await attachmentService.removeIncomingUploads(uploaded);
        res.end();
        return { __handled: true };
      } catch (error) {
        const message = controller.signal.aborted
          ? '操作方案生成超时或已停止，请重试'
          : error?.status
            ? error.message
            : '暂时无法生成操作方案，请稍后重试';
        if (started) {
          await emit({ type: 'error', error: message });
          await attachmentService.removeIncomingUploads(uploaded);
          res.end();
          return { __handled: true };
        }
        if (error?.status) throw error;
        fail(502, message);
      } finally {
        clearTimeout(timeout);
        res.off('close', abortForDisconnect);
        if (browserProvider) controller.abort();
        releaseInflight(user.id);
      }
    } finally {
      await attachmentService.removeIncomingUploads(uploaded);
    }
  }
  return { route, decorateMessages };
}
