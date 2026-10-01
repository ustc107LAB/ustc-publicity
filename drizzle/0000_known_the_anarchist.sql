CREATE TABLE `account_drafts` (
	`user_id` text NOT NULL,
	`draft_key` text NOT NULL,
	`content_json` text NOT NULL,
	`updated_at` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	PRIMARY KEY(`user_id`, `draft_key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_account_drafts_updated` ON `account_drafts` (`updated_at`);--> statement-breakpoint
CREATE TABLE `assistant_browser_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`api_key_ciphertext` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`revision` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_browser_settings_check_1" CHECK(enabled IN (0,1))
);
--> statement-breakpoint
CREATE TABLE `assistant_conversation_memory` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`summary` text NOT NULL,
	`summarized_message_count` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`title` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`operation_mode` text DEFAULT 'chat' NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_conversations_check_1" CHECK(operation_mode IN ('chat','work'))
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_conversations_user` ON `assistant_conversations` (`user_id`,`updated_at`,`id`);--> statement-breakpoint
CREATE TABLE `assistant_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`user_id` text NOT NULL,
	`rating` text NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `assistant_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_feedback_check_1" CHECK(rating IN ('up','down'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `u_assistant_feedback_message_id_user_id` ON `assistant_feedback` (`message_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `assistant_followups` (
	`message_id` text NOT NULL,
	`position` integer NOT NULL,
	`question` text NOT NULL,
	PRIMARY KEY(`message_id`, `position`),
	FOREIGN KEY (`message_id`) REFERENCES `assistant_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_followups_check_1" CHECK(position BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE TABLE `assistant_material_chunks` (
	`id` text PRIMARY KEY NOT NULL,
	`material_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`source_name` text NOT NULL,
	`location` text NOT NULL,
	`content` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`material_id`) REFERENCES `work_materials`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_chunks_material` ON `assistant_material_chunks` (`material_id`,`attachment_id`);--> statement-breakpoint
CREATE TABLE `assistant_material_files` (
	`attachment_id` text PRIMARY KEY NOT NULL,
	`material_id` text NOT NULL,
	`sha256` text NOT NULL,
	`status` text NOT NULL,
	`error` text DEFAULT '' NOT NULL,
	`indexed_at` text NOT NULL,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`material_id`) REFERENCES `work_materials`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_material_files_check_1" CHECK(status IN ('ready','unsupported','failed'))
);
--> statement-breakpoint
CREATE TABLE `assistant_message_attachments` (
	`message_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`position` integer NOT NULL,
	`context_text` text DEFAULT '' NOT NULL,
	PRIMARY KEY(`message_id`, `attachment_id`),
	FOREIGN KEY (`message_id`) REFERENCES `assistant_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_message_attachments_check_1" CHECK(position BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_message_attachments_attachment` ON `assistant_message_attachments` (`attachment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `u_assistant_message_attachments_message_id_position` ON `assistant_message_attachments` (`message_id`,`position`);--> statement-breakpoint
CREATE TABLE `assistant_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`sources_json` text DEFAULT '[]' NOT NULL,
	`actions_json` text DEFAULT '[]' NOT NULL,
	`mode` text DEFAULT 'workspace' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_messages_check_1" CHECK(role IN ('user','assistant')),
	CONSTRAINT "assistant_messages_check_2" CHECK(mode IN ('workspace','general'))
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_messages_conversation` ON `assistant_messages` (`conversation_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_assistant_messages_user` ON `assistant_messages` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `assistant_preferences` (
	`user_id` text PRIMARY KEY NOT NULL,
	`answer_style` text DEFAULT 'balanced' NOT NULL,
	`custom_instructions` text DEFAULT '' NOT NULL,
	`share_materials` integer DEFAULT 1 NOT NULL,
	`share_live_data` integer DEFAULT 1 NOT NULL,
	`share_history` integer DEFAULT 1 NOT NULL,
	`updated_at` text NOT NULL,
	`vision_enabled` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_preferences_check_1" CHECK(answer_style IN ('concise','balanced','detailed','unlimited')),
	CONSTRAINT "assistant_preferences_check_2" CHECK(share_materials IN (0,1)),
	CONSTRAINT "assistant_preferences_check_3" CHECK(share_live_data IN (0,1)),
	CONSTRAINT "assistant_preferences_check_4" CHECK(share_history IN (0,1)),
	CONSTRAINT "assistant_preferences_check_5" CHECK(vision_enabled IN (0,1))
);
--> statement-breakpoint
CREATE TABLE `assistant_provider_errors` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_provider_errors_time` ON `assistant_provider_errors` (`created_at`);--> statement-breakpoint
CREATE TABLE `assistant_provider_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`api_key_ciphertext` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`conversation_id` text,
	`model` text NOT NULL,
	`prompt_tokens` integer NOT NULL,
	`completion_tokens` integer NOT NULL,
	`total_tokens` integer NOT NULL,
	`status` text NOT NULL,
	`provider_source` text DEFAULT 'personal' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "assistant_usage_check_1" CHECK(provider_source IN ('personal','shared'))
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_usage_provider` ON `assistant_usage` (`provider_source`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_assistant_usage_user` ON `assistant_usage` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `assistant_work_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`message_id` text NOT NULL,
	`action` text NOT NULL,
	`request_json` text NOT NULL,
	`snapshot_json` text NOT NULL,
	`preview` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	`completed_at` text,
	`result_json` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `assistant_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_work_proposals_check_1" CHECK(action IN ('create','edit','claim','submit','review')),
	CONSTRAINT "assistant_work_proposals_check_2" CHECK(status IN ('pending','executing','executed','rejected','failed'))
);
--> statement-breakpoint
CREATE INDEX `idx_assistant_work_conversation` ON `assistant_work_proposals` (`conversation_id`,`message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `u_assistant_work_proposals_message_id` ON `assistant_work_proposals` (`message_id`);--> statement-breakpoint
CREATE TABLE `attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`stored_name` text NOT NULL,
	`original_name` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`created_at` text NOT NULL,
	`created_by` text NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "attachments_check_1" CHECK(size>0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `u_attachments_stored_name` ON `attachments` (`stored_name`);--> statement-breakpoint
CREATE TABLE `claims` (
	`id` text PRIMARY KEY NOT NULL,
	`slot_id` text NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`cancelled_by_task` integer DEFAULT 0 NOT NULL,
	`cancelled_by_manager` integer DEFAULT 0 NOT NULL,
	`blocker_reason` text DEFAULT '' NOT NULL,
	`blocker_since` text,
	FOREIGN KEY (`slot_id`) REFERENCES `slots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "claims_check_1" CHECK(status IN ('active','submitted','revision','approved','withdrawn')),
	CONSTRAINT "claims_check_2" CHECK(cancelled_by_task IN (0,1)),
	CONSTRAINT "claims_check_3" CHECK(cancelled_by_manager IN (0,1))
);
--> statement-breakpoint
CREATE INDEX `idx_claims_user_status` ON `claims` (`user_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_claims_slot` ON `claims` (`slot_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `unique_active_claim` ON `claims` (`slot_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `credentials` (
	`username` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`password_hash` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `u_credentials_user_id` ON `credentials` (`user_id`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text,
	`user_id` text NOT NULL,
	`action` text NOT NULL,
	`detail` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_events_task` ON `events` (`task_id`);--> statement-breakpoint
CREATE TABLE `handover_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`target_id` text NOT NULL,
	`tasks_json` text NOT NULL,
	`transfer_role` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL,
	`responded_at` text,
	FOREIGN KEY (`source_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "handover_proposals_check_1" CHECK(transfer_role IN (0,1)),
	CONSTRAINT "handover_proposals_check_2" CHECK(status IN ('pending','accepted','rejected','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `idx_handover_target` ON `handover_proposals` (`target_id`,`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `idempotency_records` (
	`user_id` text NOT NULL,
	`operation` text NOT NULL,
	`request_key` text NOT NULL,
	`result_json` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `operation`, `request_key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `notification_preferences` (
	`user_id` text PRIMARY KEY NOT NULL,
	`deadline_mode` text DEFAULT 'all' NOT NULL,
	`daily_digest` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	`quiet_start` text DEFAULT '' NOT NULL,
	`quiet_end` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notification_preferences_check_1" CHECK(deadline_mode IN ('all','day','off')),
	CONSTRAINT "notification_preferences_check_2" CHECK(daily_digest IN (0,1))
);
--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text,
	`type` text NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`read_at` text,
	`created_at` text NOT NULL,
	`deleted_at` text,
	`claim_id` text,
	`submission_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_notifications_user_dedupe` ON `notifications` (`user_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `idx_notifications_page` ON `notifications` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_notifications_user` ON `notifications` (`user_id`,`read_at`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `u_notifications_dedupe_key` ON `notifications` (`dedupe_key`);--> statement-breakpoint
CREATE TABLE `operations_events` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`user_id` text NOT NULL,
	`note` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_operations_events_type_time` ON `operations_events` (`type`,`created_at`);--> statement-breakpoint
CREATE TABLE `published_works` (
	`submission_id` text PRIMARY KEY NOT NULL,
	`channel` text NOT NULL,
	`url` text NOT NULL,
	`published_at` text,
	`note` text DEFAULT '' NOT NULL,
	`featured` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	`category` text DEFAULT '' NOT NULL,
	`tags_json` text DEFAULT '[]' NOT NULL,
	`source_credit` text DEFAULT '' NOT NULL,
	`use_scope` text DEFAULT '' NOT NULL,
	`activity_type` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "published_works_check_1" CHECK(featured IN (0,1))
);
--> statement-breakpoint
CREATE INDEX `idx_published_works_date` ON `published_works` (`published_at`);--> statement-breakpoint
CREATE TABLE `registration_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`reviewer_id` text NOT NULL,
	`decision` text NOT NULL,
	`note` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reviewer_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "registration_reviews_check_1" CHECK(decision IN ('approved','rejected'))
);
--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`submission_id` text NOT NULL,
	`user_id` text NOT NULL,
	`decision` text NOT NULL,
	`note` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reviews_check_1" CHECK(decision IN ('approved','revision'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `u_reviews_submission_id` ON `reviews` (`submission_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `showcase_favorites` (
	`user_id` text NOT NULL,
	`submission_id` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `submission_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sites_limits` (
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`bucket` integer NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`expires` integer NOT NULL,
	PRIMARY KEY(`user_id`, `kind`, `bucket`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sites_previews` (
	`user_id` text NOT NULL,
	`source_sha` text NOT NULL,
	`page` integer NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`expires` integer NOT NULL,
	PRIMARY KEY(`user_id`, `source_sha`, `page`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sites_relay_chunks` (
	`relay_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`content` text NOT NULL,
	PRIMARY KEY(`relay_id`, `sequence`),
	FOREIGN KEY (`relay_id`) REFERENCES `sites_relays`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sites_relays` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`bytes` integer NOT NULL,
	`expires` integer NOT NULL,
	`done` integer NOT NULL,
	`status` integer,
	`content_type` text,
	`error` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sites_revision` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sites_revision_check_1" CHECK(id=1)
);
--> statement-breakpoint
CREATE TABLE `sites_write_guard` (
	`token` text PRIMARY KEY NOT NULL,
	`valid` integer NOT NULL,
	CONSTRAINT "sites_write_guard_check_1" CHECK(valid=1)
);
--> statement-breakpoint
CREATE TABLE `slots` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`name` text NOT NULL,
	`capacity` integer NOT NULL,
	`hours` real NOT NULL,
	`deleted_at` text,
	`stage_deadline` text,
	`depends_on_slot_id` text,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`depends_on_slot_id`) REFERENCES `slots`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "slots_check_1" CHECK(capacity BETWEEN 1 AND 20),
	CONSTRAINT "slots_check_2" CHECK(hours>0)
);
--> statement-breakpoint
CREATE INDEX `idx_slots_stage_deadline` ON `slots` (`stage_deadline`);--> statement-breakpoint
CREATE INDEX `idx_slots_task` ON `slots` (`task_id`);--> statement-breakpoint
CREATE TABLE `submission_attachments` (
	`submission_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`position` integer NOT NULL,
	PRIMARY KEY(`submission_id`, `attachment_id`),
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "submission_attachments_check_1" CHECK(position BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `u_submission_attachments_submission_id_position` ON `submission_attachments` (`submission_id`,`position`);--> statement-breakpoint
CREATE TABLE `submissions` (
	`id` text PRIMARY KEY NOT NULL,
	`claim_id` text NOT NULL,
	`version` integer NOT NULL,
	`note` text NOT NULL,
	`link` text NOT NULL,
	`hours` real NOT NULL,
	`created_at` text NOT NULL,
	`attachment_id` text,
	`checklist_json` text DEFAULT '[]' NOT NULL,
	`change_summary` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`claim_id`) REFERENCES `claims`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "submissions_check_1" CHECK(hours>0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `u_submissions_claim_id_version` ON `submissions` (`claim_id`,`version`);--> statement-breakpoint
CREATE TABLE `task_attachments` (
	`task_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`position` integer NOT NULL,
	PRIMARY KEY(`task_id`, `attachment_id`),
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "task_attachments_check_1" CHECK(position BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE INDEX `idx_task_attachments_task` ON `task_attachments` (`task_id`,`position`);--> statement-breakpoint
CREATE UNIQUE INDEX `u_task_attachments_task_id_position` ON `task_attachments` (`task_id`,`position`);--> statement-breakpoint
CREATE TABLE `task_comments` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`submission_id` text,
	`user_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` text NOT NULL,
	`anchor_type` text DEFAULT 'general' NOT NULL,
	`anchor_text` text DEFAULT '' NOT NULL,
	`anchor_attachment_id` text,
	`anchor_page` integer,
	`anchor_x` real,
	`anchor_y` real,
	`resolved_at` text,
	`resolved_by` text,
	`resolution_status` text DEFAULT 'pending' NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`anchor_attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resolved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_task_comments_task` ON `task_comments` (`task_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `task_materials` (
	`task_id` text NOT NULL,
	`material_id` text NOT NULL,
	PRIMARY KEY(`task_id`, `material_id`),
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`material_id`) REFERENCES `work_materials`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `task_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`reference` text NOT NULL,
	`slots_json` text NOT NULL,
	`checklist_json` text NOT NULL,
	`material_ids_json` text NOT NULL,
	`created_by` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`deadline` text NOT NULL,
	`reference` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`checklist_json` text DEFAULT '[]' NOT NULL,
	`original_creator_id` text,
	`original_creator_name` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "tasks_check_1" CHECK(status IN ('active','withdrawn'))
);
--> statement-breakpoint
CREATE INDEX `idx_tasks_status_deadline` ON `tasks` (`status`,`deadline`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`created_at` text NOT NULL,
	`student_id` text,
	`nickname` text DEFAULT '' NOT NULL,
	`position` text DEFAULT '干事' NOT NULL,
	`status` text DEFAULT 'approved' NOT NULL,
	`access_role` text DEFAULT 'staff' NOT NULL,
	`avatar_attachment_id` text,
	FOREIGN KEY (`avatar_attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "users_check_1" CHECK(role IN ('admin','member')),
	CONSTRAINT "users_check_2" CHECK(status IN ('pending','approved','rejected','deleted')),
	CONSTRAINT "users_check_3" CHECK(access_role IN ('minister','vice_minister','staff'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_student_id_uq` ON `users` (`student_id`);--> statement-breakpoint
CREATE INDEX `idx_users_status` ON `users` (`status`);--> statement-breakpoint
CREATE TABLE `work_material_attachments` (
	`work_material_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`position` integer NOT NULL,
	PRIMARY KEY(`work_material_id`, `attachment_id`),
	FOREIGN KEY (`work_material_id`) REFERENCES `work_materials`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "work_material_attachments_check_1" CHECK(position BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE INDEX `idx_work_material_attachments_material` ON `work_material_attachments` (`work_material_id`,`position`);--> statement-breakpoint
CREATE UNIQUE INDEX `u_work_material_attachments_work_material_id_position` ON `work_material_attachments` (`work_material_id`,`position`);--> statement-breakpoint
CREATE TABLE `work_materials` (
	`id` text PRIMARY KEY NOT NULL,
	`category` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`link` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`pinned` integer DEFAULT 0 NOT NULL,
	`audience` text DEFAULT '' NOT NULL,
	`source_submission_id` text,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "work_materials_check_1" CHECK(category IN ('requirement','example'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_material_source_submission` ON `work_materials` (`source_submission_id`);--> statement-breakpoint
CREATE TABLE `workspace_settings` (
	`setting_key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
