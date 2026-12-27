CREATE TABLE `enable_banking_credentials` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`application_id` text NOT NULL,
	`private_key_pem` text NOT NULL,
	`updated_at` text DEFAULT (current_timestamp) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `bank_accounts` ADD `stable_account_id` text;--> statement-breakpoint
ALTER TABLE `bank_accounts` ADD `institution_country` text;