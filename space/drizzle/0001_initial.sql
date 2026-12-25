CREATE TABLE `authors` (
	`muse_id` text PRIMARY KEY NOT NULL,
	`display_name` text NOT NULL,
	`role` text DEFAULT 'author' NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`body` text NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`fear_level` integer NOT NULL,
	`author` text DEFAULT '' NOT NULL,
	`author_muse_id` text DEFAULT '' NOT NULL,
	`editor_note` text DEFAULT '' NOT NULL,
	`told_on` text DEFAULT '' NOT NULL,
	`content_hash` text NOT NULL,
	`canonical_path` text DEFAULT '' NOT NULL,
	`canonical_hash` text DEFAULT '' NOT NULL,
	`hidden` integer DEFAULT 0 NOT NULL,
	`deletion_state` text DEFAULT '' NOT NULL,
	`deletion_error` text DEFAULT '' NOT NULL,
	`registered_by` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stories_content_hash_unique` ON `stories` (`content_hash`);
--> statement-breakpoint
CREATE UNIQUE INDEX `stories_canonical_path_unique` ON `stories` (`canonical_path`) WHERE `canonical_path` <> '';
--> statement-breakpoint
INSERT OR IGNORE INTO `authors` (`muse_id`, `display_name`, `role`, `enabled`, `created_at`, `updated_at`) VALUES ('owner', 'てんこ', 'editor', 1, 0, 0);
