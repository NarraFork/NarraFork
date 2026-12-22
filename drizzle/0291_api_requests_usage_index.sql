PRAGMA foreign_keys=OFF;
--> statement-breakpoint
DROP INDEX `idx_api_requests_created`;
--> statement-breakpoint
CREATE INDEX `idx_api_requests_usage` ON `api_requests` (`created_at`,`id`,`user_id`,`narrator_id`,`kind`,`provider`,`credential_id`,`model`,`input_tokens`,`output_tokens`,`cached_input_tokens`,`cache_creation_input_tokens`,`cache_creation_5m_tokens`,`cache_creation_1h_tokens`,`reasoning_tokens`,`cache_usage_reported`,`ttft_ms`,`duration_ms`,`decode_ms`,`cost_usd`,`cost_status`,`meter_usage`,`meter_unit`);
--> statement-breakpoint
CREATE INDEX `idx_api_requests_failed` ON `api_requests` (`created_at`) WHERE "error_message" IS NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
