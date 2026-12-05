CREATE TABLE `chain_payments` (
	`tx_hash` text NOT NULL,
	`log_index` integer NOT NULL,
	`block_number` integer NOT NULL,
	`payer` text NOT NULL,
	`pay_to` text NOT NULL,
	`amount_atomic` text NOT NULL,
	PRIMARY KEY(`tx_hash`, `log_index`)
);
--> statement-breakpoint
CREATE INDEX `chain_payments_payto_idx` ON `chain_payments` (`pay_to`);--> statement-breakpoint
CREATE INDEX `chain_payments_payer_idx` ON `chain_payments` (`payer`);--> statement-breakpoint
CREATE TABLE `chain_watch` (
	`address` text PRIMARY KEY NOT NULL,
	`scanned_to` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `payer_names` (
	`address` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`name` text,
	`source` text,
	`checked_at` integer NOT NULL
);
