import { id, now } from './store.mjs';
import { cleanAssistantAnswer } from './assistant-evidence.mjs';
import { fail } from './validation.mjs';

const MAX_HISTORY_MESSAGES = 12;
export const MAX_STORED_MESSAGES = 100;
// One upstream answer can be several MB. These ceilings keep a single huge message from being
// re-served forever by GET /api/assistant/conversations/:id, and from being replayed into the
// next prompt.
export const MAX_STORED_MESSAGE_CHARS = 100000;
export const MAX_CONTEXT_MESSAGE_CHARS = 24000;
export const MAX_CONVERSATION_FETCH_CHARS = 400000;
const TRUNCATED_NOTICE = '\n\n[内容过长，服务器只保留前面的部分。]';
const MAX_CONVERSATIONS = 50;
const UUID = /^[a-f0-9-]{36}$/i;

// Applied before every INSERT of a message body, and again when stored messages are read back.
export function storedMessageContent(value) {
  const text = String(value ?? '');
  return text.length > MAX_STORED_MESSAGE_CHARS
    ? text.slice(0, MAX_STORED_MESSAGE_CHARS) + TRUNCATED_NOTICE
    : text;
}

function fitConversationBudget(messages, budget = MAX_CONVERSATION_FETCH_CHARS) {
  let total = messages.reduce((sum, message) => sum + message.content.length, 0);
  if (total <= budget) return messages;
  // Trim the oldest bodies first so the newest answer stays intact and the caller still
  // receives one record per stored message.
  for (let index = 0; index < messages.length && total > budget; index += 1) {
    const message = messages[index];
    const excess = total - budget;
    const keep = Math.max(0, message.content.length - excess);
    messages[index] = { ...message, content: message.content.slice(0, keep) };
    total -= message.content.length - keep;
  }
  return messages;
}

function contextContent(value) {
  const text = String(value ?? '');
  return text.length > MAX_CONTEXT_MESSAGE_CHARS ? text.slice(0, MAX_CONTEXT_MESSAGE_CHARS) : text;
}

function jsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function validConversationId(value) {
  const result = String(value || '').trim();
  if (!UUID.test(result)) fail(400, '对话编号格式无效');
  return result;
}

export function createAssistantConversationStore({ get, all, run }) {
  function attachmentsForConversation(userId, conversationId) {
    const byMessage = new Map();
    for (const item of all(
      `SELECT ma.message_id,a.id,a.original_name,a.mime,a.size,ma.context_text
       FROM assistant_message_attachments ma
       JOIN assistant_messages m ON m.id=ma.message_id
       JOIN attachments a ON a.id=ma.attachment_id
       WHERE m.user_id=? AND m.conversation_id=? ORDER BY m.rowid,ma.position`,
      userId,
      conversationId,
    )) {
      const values = byMessage.get(item.message_id) || [];
      values.push(item);
      byMessage.set(item.message_id, values);
    }
    return byMessage;
  }

  function storedMessages(userId, selectedConversationId, limit = MAX_STORED_MESSAGES) {
    const messages = all(
      `SELECT id,role,content,sources_json,actions_json,mode,created_at,
        (SELECT rating FROM assistant_feedback f WHERE f.message_id=assistant_messages.id AND f.user_id=?) AS feedback_rating,
        (SELECT reason FROM assistant_feedback f WHERE f.message_id=assistant_messages.id AND f.user_id=?) AS feedback_reason
       FROM assistant_messages WHERE user_id=? AND conversation_id=?
       ORDER BY created_at DESC,rowid DESC LIMIT ?`,
      userId,
      userId,
      userId,
      selectedConversationId,
      limit,
    ).reverse();
    const followups = new Map();
    for (const item of all(
      `SELECT f.message_id,f.question FROM assistant_followups f
       JOIN assistant_messages m ON m.id=f.message_id
       WHERE m.user_id=? AND m.conversation_id=? ORDER BY f.message_id,f.position`,
      userId,
      selectedConversationId,
    )) {
      const values = followups.get(item.message_id) || [];
      values.push(item.question);
      followups.set(item.message_id, values);
    }
    const attachments = attachmentsForConversation(userId, selectedConversationId);
    return fitConversationBudget(
      messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: storedMessageContent(
          message.role === 'assistant' ? cleanAssistantAnswer(message.content) : message.content,
        ),
        attachments: (attachments.get(message.id) || []).map(
          ({ id, original_name, mime, size }) => ({
            id,
            original_name,
            mime,
            size,
          }),
        ),
        sources: jsonArray(message.sources_json),
        actions: jsonArray(message.actions_json),
        followups: followups.get(message.id) || [],
        feedback: message.feedback_rating
          ? { rating: message.feedback_rating, reason: message.feedback_reason || '' }
          : null,
        mode: message.mode,
        createdAt: message.created_at,
      })),
    );
  }

  function conversationFor(userId, value) {
    const selected = get(
      'SELECT * FROM assistant_conversations WHERE id=? AND user_id=?',
      validConversationId(value),
      userId,
    );
    if (!selected) fail(404, '对话不存在或不属于当前账号');
    return { ...selected, operationMode: selected.operation_mode };
  }

  function conversationList(userId) {
    const conversations = all(
      `SELECT c.id,c.title,c.operation_mode AS operationMode,c.created_at AS createdAt,c.updated_at AS updatedAt,
        (SELECT content FROM assistant_messages m WHERE m.conversation_id=c.id
         ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1) AS preview,
        (SELECT role FROM assistant_messages m WHERE m.conversation_id=c.id
         ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1) AS previewRole,
        (SELECT COUNT(*) FROM assistant_messages m WHERE m.conversation_id=c.id) AS messageCount
       FROM assistant_conversations c WHERE c.user_id=?
       ORDER BY c.updated_at DESC,c.rowid DESC`,
      userId,
    );
    const blankModesSeen = new Set();
    return conversations
      .filter((conversation) => {
        const disposableBlank = conversation.title === '新对话' && conversation.messageCount === 0;
        if (!disposableBlank) return true;
        if (blankModesSeen.has(conversation.operationMode)) return false;
        blankModesSeen.add(conversation.operationMode);
        return true;
      })
      .map(({ previewRole, ...conversation }) => ({
        ...conversation,
        preview:
          previewRole === 'assistant'
            ? cleanAssistantAnswer(conversation.preview)
            : conversation.preview,
      }));
  }

  function reusableBlankConversation(userId, mode = 'chat') {
    return get(
      `SELECT c.id,c.user_id AS userId,c.title,c.operation_mode AS operationMode,
        c.created_at AS createdAt,c.updated_at AS updatedAt
       FROM assistant_conversations c
       WHERE c.user_id=? AND c.operation_mode=? AND c.title='新对话'
        AND NOT EXISTS (SELECT 1 FROM assistant_messages m WHERE m.conversation_id=c.id)
       ORDER BY c.updated_at DESC,c.rowid DESC LIMIT 1`,
      userId,
      mode,
    );
  }

  function createConversation(userId, title = '新对话', mode = 'chat') {
    if (
      get('SELECT COUNT(*) AS n FROM assistant_conversations WHERE user_id=?', userId).n >=
      MAX_CONVERSATIONS
    )
      fail(409, `每个账号最多保留 ${MAX_CONVERSATIONS} 个对话，请先删除不需要的对话`);
    const createdAt = now();
    const conversation = {
      id: id(),
      userId,
      title:
        String(title || '新对话')
          .trim()
          .slice(0, 40) || '新对话',
      createdAt,
      updatedAt: createdAt,
      operationMode: mode,
    };
    run(
      'INSERT INTO assistant_conversations (id,user_id,title,operation_mode,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      conversation.id,
      conversation.userId,
      conversation.title,
      conversation.operationMode,
      conversation.createdAt,
      conversation.updatedAt,
    );
    return conversation;
  }

  function latestConversation(userId, mode) {
    const selected = get(
      `SELECT * FROM assistant_conversations WHERE user_id=?${mode ? ' AND operation_mode=?' : ''}
       ORDER BY updated_at DESC,rowid DESC LIMIT 1`,
      userId,
      ...(mode ? [mode] : []),
    );
    return selected ? { ...selected, operationMode: selected.operation_mode } : null;
  }

  function preferencesFor(userId) {
    const saved = get('SELECT * FROM assistant_preferences WHERE user_id=?', userId);
    return {
      answerStyle: saved?.answer_style || 'balanced',
      customInstructions: saved?.custom_instructions || '',
      shareMaterials: saved ? Boolean(saved.share_materials) : true,
      shareLiveData: saved ? Boolean(saved.share_live_data) : true,
      shareHistory: saved ? Boolean(saved.share_history) : true,
      visionEnabled: Boolean(saved?.vision_enabled),
    };
  }

  function usageFor(userId, source) {
    const userFilter = userId ? 'user_id=? AND ' : '';
    return get(
      `SELECT COALESCE(SUM(prompt_tokens),0) AS promptTokens,
        COALESCE(SUM(completion_tokens),0) AS completionTokens,
        COALESCE(SUM(total_tokens),0) AS totalTokens,COUNT(*) AS requests
       FROM assistant_usage WHERE ${userFilter}provider_source=?
        AND date(created_at,'+8 hours')=date('now','+8 hours') AND status='completed'`,
      ...(userId ? [userId, source] : [source]),
    );
  }

  function personalUsageFor(userId) {
    return { ...usageFor(userId, 'personal'), scope: 'personal', dailyTokenLimit: null };
  }

  function sharedUsageForToday(dailyTokenLimit) {
    return {
      ...usageFor(null, 'shared'),
      scope: 'shared',
      dailyTokenLimit,
    };
  }

  function conversationContext(userId, selectedConversationId, allowHistory) {
    if (!allowHistory) return { history: [], summary: '' };
    const allMessages = storedMessages(userId, selectedConversationId, MAX_STORED_MESSAGES);
    const attachments = attachmentsForConversation(userId, selectedConversationId);
    let remainingAttachmentText = 12000;
    const withAttachmentContext = (messages) => {
      const result = messages.map(({ id, role, content }) => ({ id, role, content }));
      for (const message of result.toReversed()) {
        if (message.role !== 'user' || remainingAttachmentText <= 0) continue;
        const files = attachments.get(message.id) || [];
        const included = [];
        for (const file of files) {
          if (remainingAttachmentText <= 0) break;
          const excerpt = file.context_text.slice(0, Math.min(3000, remainingAttachmentText));
          remainingAttachmentText -= excerpt.length;
          included.push(`附件：${file.original_name}\n${excerpt}`);
        }
        if (included.length)
          message.content += `\n\n此前上传的附件摘录：\n${included.join('\n\n')}`;
      }
      return result.map(({ role, content }) => ({ role, content: contextContent(content) }));
    };
    if (allMessages.length <= MAX_HISTORY_MESSAGES)
      return {
        history: withAttachmentContext(allMessages),
        summary: '',
      };
    const recent = allMessages.slice(-MAX_HISTORY_MESSAGES);
    const older = allMessages.slice(0, -MAX_HISTORY_MESSAGES);
    const summary = older
      .slice(-30)
      .map(
        (message) =>
          `${message.role === 'user' ? '用户' : '小宣'}：${message.content.slice(0, 500)}`,
      )
      .join('\n')
      .slice(-6000);
    run(
      `INSERT INTO assistant_conversation_memory
        (conversation_id,summary,summarized_message_count,updated_at) VALUES (?,?,?,?)
       ON CONFLICT(conversation_id) DO UPDATE SET summary=excluded.summary,
        summarized_message_count=excluded.summarized_message_count,updated_at=excluded.updated_at`,
      selectedConversationId,
      summary,
      older.length,
      now(),
    );
    return {
      history: withAttachmentContext(recent),
      summary,
    };
  }

  return {
    storedMessages,
    conversationFor,
    conversationList,
    reusableBlankConversation,
    createConversation,
    latestConversation,
    preferencesFor,
    personalUsageFor,
    sharedUsageForToday,
    conversationContext,
  };
}
