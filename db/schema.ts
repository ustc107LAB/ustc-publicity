// Sites schema mirrors the existing v28 business schema.
import {
  sqliteTable,
  AnySQLiteColumn,
  uniqueIndex,
  index,
  foreignKey,
  check,
  text,
  integer,
  real,
  primaryKey,
  numeric,
  blob,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
export const sitesJobs = sqliteTable('sites_jobs', {
  key: text().primaryKey(),
  value: text().notNull(),
});
export const sitesPdfPackets = sqliteTable(
  'sites_pdf_packets',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceSha: text('source_sha').notNull(),
    totalPages: integer('total_pages').notNull(),
    inspected: integer().notNull(),
    scanned: integer().notNull(),
    expires: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sourceSha] })],
);
export const sitesThrottle = sqliteTable(
  'sites_throttle',
  {
    key: text().notNull(),
    bucket: integer().notNull(),
    count: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.key, table.bucket] })],
);
export const sitesInflight = sqliteTable(
  'sites_inflight',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    amount: integer().notNull(),
    day: text().notNull(),
    unlimited: integer().notNull(),
    expires: integer().notNull(),
  },
  (table) => [index('sites_inflight_user').on(table.userId, table.expires)],
);
export const users = sqliteTable(
  'users',
  {
    id: text().primaryKey(),
    name: text().notNull(),
    role: text().notNull(),
    createdAt: text('created_at').notNull(),
    studentId: text('student_id'),
    nickname: text().default('').notNull(),
    position: text().default('干事').notNull(),
    status: text().default('approved').notNull(),
    accessRole: text('access_role').default('staff').notNull(),
    avatarAttachmentId: text('avatar_attachment_id').references(
      (): AnySQLiteColumn => attachments.id,
    ),
  },
  (table) => [
    uniqueIndex('users_student_id_uq')
      .on(table.studentId)
      .where(sql.raw("student_id IS NOT NULL AND student_id!=''")),
    index('idx_users_status').on(table.status),
    check('users_check_1', sql.raw("role IN ('admin','member')")),
    check('users_check_2', sql.raw("status IN ('pending','approved','rejected','deleted')")),
    check('users_check_3', sql.raw("access_role IN ('minister','vice_minister','staff')")),
  ],
);
export const sessions = sqliteTable(
  'sessions',
  {
    hash: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    expires: integer().notNull(),
  },
  (table) => [],
);
export const credentials = sqliteTable(
  'credentials',
  {
    username: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    passwordHash: text('password_hash').notNull(),
  },
  (table) => [uniqueIndex('u_credentials_user_id').on(table.userId)],
);
export const workspaceSettings = sqliteTable(
  'workspace_settings',
  {
    settingKey: text('setting_key').primaryKey(),
    value: text().notNull(),
  },
  (table) => [],
);
export const registrationReviews = sqliteTable(
  'registration_reviews',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    reviewerId: text('reviewer_id')
      .notNull()
      .references(() => users.id),
    decision: text().notNull(),
    note: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    check('registration_reviews_check_1', sql.raw("decision IN ('approved','rejected')")),
  ],
);
export const tasks = sqliteTable(
  'tasks',
  {
    id: text().primaryKey(),
    title: text().notNull(),
    description: text().notNull(),
    deadline: text().notNull(),
    reference: text().notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: text('created_at').notNull(),
    status: text().default('active').notNull(),
    revision: integer().default(1).notNull(),
    checklistJson: text('checklist_json').default('[]').notNull(),
    originalCreatorId: text('original_creator_id'),
    originalCreatorName: text('original_creator_name').default('').notNull(),
  },
  (table) => [
    index('idx_tasks_status_deadline').on(table.status, table.deadline),
    check('tasks_check_1', sql.raw("status IN ('active','withdrawn')")),
  ],
);
export const slots = sqliteTable(
  'slots',
  {
    id: text().primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id),
    name: text().notNull(),
    capacity: integer().notNull(),
    hours: real().notNull(),
    deletedAt: text('deleted_at'),
    stageDeadline: text('stage_deadline'),
    dependsOnSlotId: text('depends_on_slot_id'),
  },
  (table) => [
    index('idx_slots_stage_deadline').on(table.stageDeadline),
    index('idx_slots_task').on(table.taskId),
    foreignKey(() => ({
      columns: [table.dependsOnSlotId],
      foreignColumns: [table.id],
      name: 'slots_depends_on_slot_id_slots_id_fk',
    })),
    check('slots_check_1', sql.raw('capacity BETWEEN 1 AND 20')),
    check('slots_check_2', sql.raw('hours>0')),
  ],
);
export const claims = sqliteTable(
  'claims',
  {
    id: text().primaryKey(),
    slotId: text('slot_id')
      .notNull()
      .references(() => slots.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    status: text().notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    cancelledByTask: integer('cancelled_by_task').default(0).notNull(),
    cancelledByManager: integer('cancelled_by_manager').default(0).notNull(),
    blockerReason: text('blocker_reason').default('').notNull(),
    blockerSince: text('blocker_since'),
  },
  (table) => [
    index('idx_claims_user_status').on(table.userId, table.status),
    index('idx_claims_slot').on(table.slotId),
    uniqueIndex('unique_active_claim')
      .on(table.slotId, table.userId)
      .where(sql.raw("status!='withdrawn'")),
    check(
      'claims_check_1',
      sql.raw("status IN ('active','submitted','revision','approved','withdrawn')"),
    ),
    check('claims_check_2', sql.raw('cancelled_by_task IN (0,1)')),
    check('claims_check_3', sql.raw('cancelled_by_manager IN (0,1)')),
  ],
);
export const submissions = sqliteTable(
  'submissions',
  {
    id: text().primaryKey(),
    claimId: text('claim_id')
      .notNull()
      .references(() => claims.id),
    version: integer().notNull(),
    note: text().notNull(),
    link: text().notNull(),
    hours: real().notNull(),
    createdAt: text('created_at').notNull(),
    attachmentId: text('attachment_id').references(() => attachments.id),
    checklistJson: text('checklist_json').default('[]').notNull(),
    changeSummary: text('change_summary').default('').notNull(),
  },
  (table) => [
    uniqueIndex('u_submissions_claim_id_version').on(table.claimId, table.version),
    check('submissions_check_1', sql.raw('hours>0')),
  ],
);
export const attachments = sqliteTable(
  'attachments',
  {
    id: text().primaryKey(),
    storedName: text('stored_name').notNull(),
    originalName: text('original_name').notNull(),
    mime: text().notNull(),
    size: integer().notNull(),
    sha256: text().notNull(),
    createdAt: text('created_at').notNull(),
    createdBy: text('created_by')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
  },
  (table) => [
    uniqueIndex('u_attachments_stored_name').on(table.storedName),
    check('attachments_check_1', sql.raw('size>0')),
  ],
);
export const taskAttachments = sqliteTable(
  'task_attachments',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachments.id),
    position: integer().notNull(),
  },
  (table) => [
    index('idx_task_attachments_task').on(table.taskId, table.position),
    primaryKey({
      columns: [table.taskId, table.attachmentId],
      name: 'task_attachments_task_id_attachment_id_pk',
    }),
    uniqueIndex('u_task_attachments_task_id_position').on(table.taskId, table.position),
    check('task_attachments_check_1', sql.raw('position BETWEEN 0 AND 4')),
  ],
);
export const submissionAttachments = sqliteTable(
  'submission_attachments',
  {
    submissionId: text('submission_id')
      .notNull()
      .references(() => submissions.id),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachments.id),
    position: integer().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.submissionId, table.attachmentId],
      name: 'submission_attachments_submission_id_attachment_id_pk',
    }),
    uniqueIndex('u_submission_attachments_submission_id_position').on(
      table.submissionId,
      table.position,
    ),
    check('submission_attachments_check_1', sql.raw('position BETWEEN 0 AND 4')),
  ],
);
export const reviews = sqliteTable(
  'reviews',
  {
    id: text().primaryKey(),
    submissionId: text('submission_id')
      .notNull()
      .references(() => submissions.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    decision: text().notNull(),
    note: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('u_reviews_submission_id').on(table.submissionId),
    check('reviews_check_1', sql.raw("decision IN ('approved','revision')")),
  ],
);
export const workMaterials = sqliteTable(
  'work_materials',
  {
    id: text().primaryKey(),
    category: text().notNull(),
    title: text().notNull(),
    description: text().notNull(),
    link: text().notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    pinned: integer().default(0).notNull(),
    audience: text().default('').notNull(),
    sourceSubmissionId: text('source_submission_id').references(() => submissions.id, {
      onDelete: 'set null',
    }),
  },
  (table) => [
    uniqueIndex('idx_material_source_submission').on(table.sourceSubmissionId),
    check('work_materials_check_1', sql.raw("category IN ('requirement','example')")),
  ],
);
export const workMaterialAttachments = sqliteTable(
  'work_material_attachments',
  {
    workMaterialId: text('work_material_id')
      .notNull()
      .references(() => workMaterials.id),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachments.id),
    position: integer().notNull(),
  },
  (table) => [
    index('idx_work_material_attachments_material').on(table.workMaterialId, table.position),
    primaryKey({
      columns: [table.workMaterialId, table.attachmentId],
      name: 'work_material_attachments_work_material_id_attachment_id_pk',
    }),
    uniqueIndex('u_work_material_attachments_work_material_id_position').on(
      table.workMaterialId,
      table.position,
    ),
    check('work_material_attachments_check_1', sql.raw('position BETWEEN 0 AND 4')),
  ],
);
export const assistantConversations = sqliteTable(
  'assistant_conversations',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    title: text().notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    operationMode: text('operation_mode').default('chat').notNull(),
  },
  (table) => [
    index('idx_assistant_conversations_user').on(table.userId, table.updatedAt, table.id),
    check('assistant_conversations_check_1', sql.raw("operation_mode IN ('chat','work')")),
  ],
);
export const assistantMessages = sqliteTable(
  'assistant_messages',
  {
    id: text().primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversations.id, {
        onDelete: 'cascade',
      }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    role: text().notNull(),
    content: text().notNull(),
    sourcesJson: text('sources_json').default('[]').notNull(),
    actionsJson: text('actions_json').default('[]').notNull(),
    mode: text().default('workspace').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_assistant_messages_conversation').on(
      table.conversationId,
      table.createdAt,
      table.id,
    ),
    index('idx_assistant_messages_user').on(table.userId, table.createdAt, table.id),
    check('assistant_messages_check_1', sql.raw("role IN ('user','assistant')")),
    check('assistant_messages_check_2', sql.raw("mode IN ('workspace','general')")),
  ],
);
export const assistantProviderSettings = sqliteTable(
  'assistant_provider_settings',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    apiKeyCiphertext: text('api_key_ciphertext').notNull(),
    baseUrl: text('base_url').notNull(),
    model: text().notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [],
);
export const assistantPreferences = sqliteTable(
  'assistant_preferences',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    answerStyle: text('answer_style').default('balanced').notNull(),
    customInstructions: text('custom_instructions').default('').notNull(),
    shareMaterials: integer('share_materials').default(1).notNull(),
    shareLiveData: integer('share_live_data').default(1).notNull(),
    shareHistory: integer('share_history').default(1).notNull(),
    updatedAt: text('updated_at').notNull(),
    visionEnabled: integer('vision_enabled').default(0).notNull(),
  },
  (table) => [
    check(
      'assistant_preferences_check_1',
      sql.raw("answer_style IN ('concise','balanced','detailed','unlimited')"),
    ),
    check('assistant_preferences_check_2', sql.raw('share_materials IN (0,1)')),
    check('assistant_preferences_check_3', sql.raw('share_live_data IN (0,1)')),
    check('assistant_preferences_check_4', sql.raw('share_history IN (0,1)')),
    check('assistant_preferences_check_5', sql.raw('vision_enabled IN (0,1)')),
  ],
);
export const assistantConversationMemory = sqliteTable(
  'assistant_conversation_memory',
  {
    conversationId: text('conversation_id')
      .primaryKey()
      .references(() => assistantConversations.id, {
        onDelete: 'cascade',
      }),
    summary: text().notNull(),
    summarizedMessageCount: integer('summarized_message_count').default(0).notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [],
);
export const assistantFeedback = sqliteTable(
  'assistant_feedback',
  {
    id: text().primaryKey(),
    messageId: text('message_id')
      .notNull()
      .references(() => assistantMessages.id, {
        onDelete: 'cascade',
      }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    rating: text().notNull(),
    reason: text().default('').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('u_assistant_feedback_message_id_user_id').on(table.messageId, table.userId),
    check('assistant_feedback_check_1', sql.raw("rating IN ('up','down')")),
  ],
);
export const assistantFollowups = sqliteTable(
  'assistant_followups',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => assistantMessages.id, {
        onDelete: 'cascade',
      }),
    position: integer().notNull(),
    question: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.messageId, table.position],
      name: 'assistant_followups_message_id_position_pk',
    }),
    check('assistant_followups_check_1', sql.raw('position BETWEEN 0 AND 4')),
  ],
);
export const assistantUsage = sqliteTable(
  'assistant_usage',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    conversationId: text('conversation_id').references(() => assistantConversations.id, {
      onDelete: 'set null',
    }),
    model: text().notNull(),
    promptTokens: integer('prompt_tokens').notNull(),
    completionTokens: integer('completion_tokens').notNull(),
    totalTokens: integer('total_tokens').notNull(),
    status: text().notNull(),
    providerSource: text('provider_source').default('personal').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_assistant_usage_provider').on(table.providerSource, table.createdAt, table.id),
    index('idx_assistant_usage_user').on(table.userId, table.createdAt, table.id),
    check('assistant_usage_check_1', sql.raw("provider_source IN ('personal','shared')")),
  ],
);
export const assistantMaterialFiles = sqliteTable(
  'assistant_material_files',
  {
    attachmentId: text('attachment_id')
      .primaryKey()
      .references(() => attachments.id, {
        onDelete: 'cascade',
      }),
    materialId: text('material_id')
      .notNull()
      .references(() => workMaterials.id, {
        onDelete: 'cascade',
      }),
    sha256: text().notNull(),
    status: text().notNull(),
    error: text().default('').notNull(),
    indexedAt: text('indexed_at').notNull(),
  },
  (table) => [
    check(
      'assistant_material_files_check_1',
      sql.raw("status IN ('ready','unsupported','failed')"),
    ),
  ],
);
export const assistantMaterialChunks = sqliteTable(
  'assistant_material_chunks',
  {
    id: text().primaryKey(),
    materialId: text('material_id')
      .notNull()
      .references(() => workMaterials.id, {
        onDelete: 'cascade',
      }),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachments.id, {
        onDelete: 'cascade',
      }),
    sourceName: text('source_name').notNull(),
    location: text().notNull(),
    content: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('idx_assistant_chunks_material').on(table.materialId, table.attachmentId)],
);
export const events = sqliteTable(
  'events',
  {
    id: text().primaryKey(),
    taskId: text('task_id').references(() => tasks.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    action: text().notNull(),
    detail: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('idx_events_task').on(table.taskId)],
);
export const notifications = sqliteTable(
  'notifications',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    taskId: text('task_id').references(() => tasks.id),
    type: text().notNull(),
    title: text().notNull(),
    content: text().notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    readAt: text('read_at'),
    createdAt: text('created_at').notNull(),
    deletedAt: text('deleted_at'),
    claimId: text('claim_id'),
    submissionId: text('submission_id'),
  },
  (table) => [
    index('idx_notifications_user_dedupe').on(table.userId, table.dedupeKey),
    index('idx_notifications_page').on(table.userId, table.createdAt, table.id),
    index('idx_notifications_user').on(table.userId, table.readAt, table.createdAt),
    uniqueIndex('u_notifications_dedupe_key').on(table.dedupeKey),
  ],
);
export const taskMaterials = sqliteTable(
  'task_materials',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, {
        onDelete: 'cascade',
      }),
    materialId: text('material_id')
      .notNull()
      .references(() => workMaterials.id, {
        onDelete: 'cascade',
      }),
  },
  (table) => [
    primaryKey({
      columns: [table.taskId, table.materialId],
      name: 'task_materials_task_id_material_id_pk',
    }),
  ],
);
export const assistantBrowserSettings = sqliteTable(
  'assistant_browser_settings',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    apiKeyCiphertext: text('api_key_ciphertext').notNull(),
    baseUrl: text('base_url').notNull(),
    model: text().notNull(),
    enabled: integer().default(1).notNull(),
    revision: text().notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [check('assistant_browser_settings_check_1', sql.raw('enabled IN (0,1)'))],
);
export const assistantMessageAttachments = sqliteTable(
  'assistant_message_attachments',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => assistantMessages.id, {
        onDelete: 'cascade',
      }),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachments.id, {
        onDelete: 'cascade',
      }),
    position: integer().notNull(),
    contextText: text('context_text').default('').notNull(),
  },
  (table) => [
    index('idx_assistant_message_attachments_attachment').on(table.attachmentId),
    primaryKey({
      columns: [table.messageId, table.attachmentId],
      name: 'assistant_message_attachments_message_id_attachment_id_pk',
    }),
    uniqueIndex('u_assistant_message_attachments_message_id_position').on(
      table.messageId,
      table.position,
    ),
    check('assistant_message_attachments_check_1', sql.raw('position BETWEEN 0 AND 4')),
  ],
);
export const taskComments = sqliteTable(
  'task_comments',
  {
    id: text().primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, {
        onDelete: 'cascade',
      }),
    submissionId: text('submission_id').references(() => submissions.id, {
      onDelete: 'cascade',
    }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    content: text().notNull(),
    createdAt: text('created_at').notNull(),
    anchorType: text('anchor_type').default('general').notNull(),
    anchorText: text('anchor_text').default('').notNull(),
    anchorAttachmentId: text('anchor_attachment_id').references(() => attachments.id, {
      onDelete: 'set null',
    }),
    anchorPage: integer('anchor_page'),
    anchorX: real('anchor_x'),
    anchorY: real('anchor_y'),
    resolvedAt: text('resolved_at'),
    resolvedBy: text('resolved_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    resolutionStatus: text('resolution_status').default('pending').notNull(),
  },
  (table) => [index('idx_task_comments_task').on(table.taskId, table.createdAt, table.id)],
);
export const publishedWorks = sqliteTable(
  'published_works',
  {
    submissionId: text('submission_id')
      .primaryKey()
      .references(() => submissions.id, {
        onDelete: 'cascade',
      }),
    channel: text().notNull(),
    url: text().notNull(),
    publishedAt: text('published_at'),
    note: text().default('').notNull(),
    featured: integer().default(0).notNull(),
    updatedAt: text('updated_at').notNull(),
    category: text().default('').notNull(),
    tagsJson: text('tags_json').default('[]').notNull(),
    sourceCredit: text('source_credit').default('').notNull(),
    useScope: text('use_scope').default('').notNull(),
    activityType: text('activity_type').default('').notNull(),
  },
  (table) => [
    index('idx_published_works_date').on(table.publishedAt),
    check('published_works_check_1', sql.raw('featured IN (0,1)')),
  ],
);
export const accountDrafts = sqliteTable(
  'account_drafts',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    draftKey: text('draft_key').notNull(),
    contentJson: text('content_json').notNull(),
    updatedAt: text('updated_at').notNull(),
    revision: integer().default(1).notNull(),
  },
  (table) => [
    index('idx_account_drafts_updated').on(table.updatedAt),
    primaryKey({
      columns: [table.userId, table.draftKey],
      name: 'account_drafts_user_id_draft_key_pk',
    }),
  ],
);
export const idempotencyRecords = sqliteTable(
  'idempotency_records',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    operation: text().notNull(),
    requestKey: text('request_key').notNull(),
    resultJson: text('result_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.operation, table.requestKey],
      name: 'idempotency_records_user_id_operation_request_key_pk',
    }),
  ],
);
export const taskTemplates = sqliteTable(
  'task_templates',
  {
    id: text().primaryKey(),
    title: text().notNull(),
    description: text().notNull(),
    reference: text().notNull(),
    slotsJson: text('slots_json').notNull(),
    checklistJson: text('checklist_json').notNull(),
    materialIdsJson: text('material_ids_json').notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [],
);
export const notificationPreferences = sqliteTable(
  'notification_preferences',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    deadlineMode: text('deadline_mode').default('all').notNull(),
    dailyDigest: integer('daily_digest').default(0).notNull(),
    updatedAt: text('updated_at').notNull(),
    quietStart: text('quiet_start').default('').notNull(),
    quietEnd: text('quiet_end').default('').notNull(),
  },
  (table) => [
    check('notification_preferences_check_1', sql.raw("deadline_mode IN ('all','day','off')")),
    check('notification_preferences_check_2', sql.raw('daily_digest IN (0,1)')),
  ],
);
export const handoverProposals = sqliteTable(
  'handover_proposals',
  {
    id: text().primaryKey(),
    sourceId: text('source_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    targetId: text('target_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    tasksJson: text('tasks_json').notNull(),
    transferRole: integer('transfer_role').default(0).notNull(),
    status: text().default('pending').notNull(),
    createdAt: text('created_at').notNull(),
    respondedAt: text('responded_at'),
  },
  (table) => [
    index('idx_handover_target').on(table.targetId, table.status, table.createdAt),
    check('handover_proposals_check_1', sql.raw('transfer_role IN (0,1)')),
    check(
      'handover_proposals_check_2',
      sql.raw("status IN ('pending','accepted','rejected','cancelled')"),
    ),
  ],
);
export const showcaseFavorites = sqliteTable(
  'showcase_favorites',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    submissionId: text('submission_id')
      .notNull()
      .references(() => submissions.id, {
        onDelete: 'cascade',
      }),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.submissionId],
      name: 'showcase_favorites_user_id_submission_id_pk',
    }),
  ],
);
export const operationsEvents = sqliteTable(
  'operations_events',
  {
    id: text().primaryKey(),
    type: text().notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    note: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('idx_operations_events_type_time').on(table.type, table.createdAt)],
);
export const assistantProviderErrors = sqliteTable(
  'assistant_provider_errors',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    status: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('idx_assistant_provider_errors_time').on(table.createdAt)],
);
export const assistantWorkProposals = sqliteTable(
  'assistant_work_proposals',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversations.id, {
        onDelete: 'cascade',
      }),
    messageId: text('message_id')
      .notNull()
      .references(() => assistantMessages.id, {
        onDelete: 'cascade',
      }),
    action: text().notNull(),
    requestJson: text('request_json').notNull(),
    snapshotJson: text('snapshot_json').notNull(),
    preview: text().notNull(),
    status: text().default('pending').notNull(),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull(),
    completedAt: text('completed_at'),
    resultJson: text('result_json'),
  },
  (table) => [
    index('idx_assistant_work_conversation').on(table.conversationId, table.messageId),
    uniqueIndex('u_assistant_work_proposals_message_id').on(table.messageId),
    check(
      'assistant_work_proposals_check_1',
      sql.raw("action IN ('create','edit','claim','submit','review')"),
    ),
    check(
      'assistant_work_proposals_check_2',
      sql.raw("status IN ('pending','executing','executed','rejected','failed')"),
    ),
  ],
);
export const sitesRevision = sqliteTable(
  'sites_revision',
  {
    id: integer().primaryKey(),
    revision: integer().default(0).notNull(),
  },
  (table) => [check('sites_revision_check_1', sql.raw('id=1'))],
);
export const sitesWriteGuard = sqliteTable(
  'sites_write_guard',
  {
    token: text().primaryKey(),
    valid: integer().notNull(),
  },
  (table) => [check('sites_write_guard_check_1', sql.raw('valid=1'))],
);
export const sitesRelays = sqliteTable(
  'sites_relays',
  {
    id: text().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    sequence: integer().notNull(),
    bytes: integer().notNull(),
    expires: integer().notNull(),
    done: integer().notNull(),
    status: integer(),
    contentType: text('content_type'),
    error: text().notNull(),
  },
  (table) => [],
);
export const sitesRelayChunks = sqliteTable(
  'sites_relay_chunks',
  {
    relayId: text('relay_id')
      .notNull()
      .references(() => sitesRelays.id, {
        onDelete: 'cascade',
      }),
    sequence: integer().notNull(),
    content: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.relayId, table.sequence],
      name: 'sites_relay_chunks_relay_id_sequence_pk',
    }),
  ],
);
export const sitesPreviews = sqliteTable(
  'sites_previews',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    sourceSha: text('source_sha').notNull(),
    page: integer().notNull(),
    mime: text().notNull(),
    size: integer().notNull(),
    expires: integer().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.sourceSha, table.page],
      name: 'sites_previews_user_id_source_sha_page_pk',
    }),
  ],
);
export const sitesLimits = sqliteTable(
  'sites_limits',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, {
        onDelete: 'cascade',
      }),
    kind: text().notNull(),
    bucket: integer().notNull(),
    count: integer().default(0).notNull(),
    expires: integer().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.kind, table.bucket],
      name: 'sites_limits_user_id_kind_bucket_pk',
    }),
  ],
);
