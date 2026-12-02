CREATE TABLE `listing_stats` (
	`listing_id` text NOT NULL,
	`day` integer NOT NULL,
	`event` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`listing_id`, `day`, `event`),
	FOREIGN KEY (`listing_id`) REFERENCES `listings`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `listing_visitors` (
	`listing_id` text NOT NULL,
	`day` integer NOT NULL,
	`visitor` text NOT NULL,
	PRIMARY KEY(`listing_id`, `day`, `visitor`)
);
