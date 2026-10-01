DROP INDEX `unique_active_claim`;--> statement-breakpoint
CREATE UNIQUE INDEX `unique_active_claim` ON `claims` (`slot_id`,`user_id`) WHERE status!='withdrawn';--> statement-breakpoint
DROP INDEX `users_student_id_uq`;--> statement-breakpoint
CREATE UNIQUE INDEX `users_student_id_uq` ON `users` (`student_id`) WHERE student_id IS NOT NULL AND student_id!='';