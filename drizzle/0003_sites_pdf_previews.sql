CREATE TABLE `sites_pdf_packets` (
	`user_id` text NOT NULL,
	`source_sha` text NOT NULL,
	`total_pages` integer NOT NULL,
	`inspected` integer NOT NULL,
	`scanned` integer NOT NULL,
	`expires` integer NOT NULL,
	PRIMARY KEY(`user_id`, `source_sha`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
