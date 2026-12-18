/**
 * Admin-adjustable retention for the append-only tables the background job prunes
 * (`server/services/table-retention-maintenance.ts`). Defaults live with the job in
 * `server/services/table-retention-policy.ts:TABLE_RETENTION`; the settings response carries them
 * as `tableRetentionDefaults` so clients never restate the numbers.
 *
 * The orphan race guard (`TABLE_RETENTION.orphanGraceDays`) is deliberately not here: it protects
 * an in-flight write from a concurrent narrator deletion and is not a retention choice.
 */
export const TABLE_RETENTION_SETTING_FIELDS = [
	"aclEventsDays",
	"integrationAuditDays",
	"oauthSecurityEventsDays",
	"oauthTokenGraceDays",
	"oauthCodeGraceDays",
	"scheduledTaskRunsMinDays",
	"scheduledTaskRunsKeepLatest",
] as const;
export type TableRetentionSettingField = (typeof TABLE_RETENTION_SETTING_FIELDS)[number];
export type TableRetentionSettings = Record<TableRetentionSettingField, number>;

/**
 * Inclusive integer bounds per field.
 *   - The three audit logs (ACL, integration, OAuth security events): at least 90 days, so an
 *     admin investigating an incident still finds the last quarter of history.
 *   - OAuth token/code grace: at least 1 day. Reuse detection does not depend on this grace: a
 *     token row is only eligible once its access, refresh AND refresh-family expiries have all
 *     passed, and after the family expiry a presented token is rejected as expired anyway. The
 *     day absorbs clock skew and in-flight exchanges.
 *   - Scheduled task runs: at least 1 day and the newest 10 runs; the keep count is capped at
 *     10 000 because the job finds each task's keep boundary with one `OFFSET keepLatest - 1`
 *     index probe on the main thread, whose cost grows with the offset.
 *   - Day windows cap at 36 500 (as storage retention does), which is effectively "keep".
 */
export const TABLE_RETENTION_SETTING_BOUNDS: Record<
	TableRetentionSettingField,
	{ min: number; max: number }
> = {
	aclEventsDays: { min: 90, max: 36_500 },
	integrationAuditDays: { min: 90, max: 36_500 },
	oauthSecurityEventsDays: { min: 90, max: 36_500 },
	oauthTokenGraceDays: { min: 1, max: 365 },
	oauthCodeGraceDays: { min: 1, max: 365 },
	scheduledTaskRunsMinDays: { min: 1, max: 36_500 },
	scheduledTaskRunsKeepLatest: { min: 10, max: 10_000 },
};

export function isValidTableRetentionValue(
	field: TableRetentionSettingField,
	value: unknown,
): value is number {
	const { min, max } = TABLE_RETENTION_SETTING_BOUNDS[field];
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
