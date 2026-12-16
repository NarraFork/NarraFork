/**
 * Retention windows for the append-only tables that nothing else bounds.
 *
 * `TABLE_RETENTION` holds the defaults. Every field but `orphanGraceDays` is admin-adjustable
 * through `settings.tableRetention` (bounds in `shared/table-retention.ts`); the maintenance job
 * (`table-retention-maintenance.ts`) reads the current settings on every tick. A window is a lower
 * bound on how long a row is kept, never a promise to delete it at that moment: the job removes
 * eligible rows in small shards when it gets to them.
 *
 * Tables deliberately NOT covered, and why, are listed in `knowledge/data/table-retention.md`
 * (user-visible history, rows other code still reads, tables bounded elsewhere).
 */

import {
	isValidTableRetentionValue,
	TABLE_RETENTION_SETTING_BOUNDS,
	TABLE_RETENTION_SETTING_FIELDS,
	type TableRetentionSettings,
} from "@shared/table-retention";

const DAY_MS = 86_400_000;

export const TABLE_RETENTION = {
	/** `acl_events`: who changed whose access. Admins page through it, so keep a full year. */
	aclEventsDays: 365,
	/** `integration_audit_events`: integration control/denial audit, readable per authority. */
	integrationAuditDays: 180,
	/** `oauth_security_events`: rate-limit transitions; written, never read back. */
	oauthSecurityEventsDays: 90,
	/**
	 * `oauth_access_tokens`: a row is removed only after its access expiry, its refresh expiry AND
	 * its refresh-family expiry have all passed, plus this grace. Revoked rows are kept until then
	 * because a presented rotated-away refresh token is how reuse detection finds a stolen family.
	 */
	oauthTokenGraceDays: 7,
	/** `oauth_authorization_codes`: 10-minute single-use codes, removed this long after expiry. */
	oauthCodeGraceDays: 1,
	/** `scheduled_task_runs`: the newest N runs of every task are always kept... */
	scheduledTaskRunsKeepLatest: 1_000,
	/** ...and so is every run younger than this; only rows outside both are removed. */
	scheduledTaskRunsMinDays: 30,
	/**
	 * Orphan sweeps (`runtime_publication_outbox` by recipient, `file_change_execution_segments` by
	 * narrator): a row whose narrator no longer exists is touched only after it has been idle this
	 * long, so a deletion racing an in-flight write never loses that write. A race guard, not a
	 * retention choice, so it is not an admin setting.
	 */
	orphanGraceDays: 1,
} as const;

/** The admin-adjustable windows at their defaults (a fresh object each call). */
export function tableRetentionDefaults(): TableRetentionSettings {
	const { orphanGraceDays: _internal, ...windows } = TABLE_RETENTION;
	return { ...windows };
}

/**
 * The windows the job applies: each field of `windows` that is in bounds, and for any that is
 * missing or out of bounds the longest window its bounds allow (the most it keeps). Settings are
 * validated on load and save, so this is a guard: a bad field must not stop the other rules, and
 * must never make the job delete more than the stored policy would.
 */
export function effectiveTableRetention(windows: unknown): TableRetentionSettings {
	const source = windows && typeof windows === "object" ? (windows as Record<string, unknown>) : {};
	const result = tableRetentionDefaults();
	for (const field of TABLE_RETENTION_SETTING_FIELDS) {
		const value = source[field];
		result[field] = isValidTableRetentionValue(field, value)
			? value
			: TABLE_RETENTION_SETTING_BOUNDS[field].max;
	}
	return result;
}

/** Rows per DELETE statement: one statement is one short implicit transaction. */
export const TABLE_RETENTION_SHARD_ROWS = 500;
/** Parent keys probed per orphan-scan shard; each probe is one index seek. */
export const TABLE_RETENTION_KEY_PROBES = 50;
export const TABLE_RETENTION_INTERVAL_MS = 60_000;
/** A tick stops starting shards once it has run this long; it always yields between shards. */
export const TABLE_RETENTION_TICK_BUDGET_MS = 50;
export const TABLE_RETENTION_SHARDS_PER_RULE_PER_TICK = 4;

export interface TableRetentionCutoffs {
	aclEvents: string;
	integrationAudit: string;
	oauthSecurityEvents: string;
	oauthTokens: string;
	oauthCodes: string;
	scheduledTaskRuns: string;
	/** Not a time: how many of each task's newest runs are always kept. */
	scheduledTaskRunsKeepLatest: number;
	orphans: string;
}

/**
 * ISO cutoffs (rows strictly older are eligible). Stored timestamps are `toISOString()` text.
 * `windows` is the current `settings.tableRetention`; omitted, the defaults apply.
 */
export function tableRetentionCutoffs(
	now: number,
	windows: TableRetentionSettings = TABLE_RETENTION,
): TableRetentionCutoffs {
	const before = (days: number) => new Date(now - days * DAY_MS).toISOString();
	return {
		aclEvents: before(windows.aclEventsDays),
		integrationAudit: before(windows.integrationAuditDays),
		oauthSecurityEvents: before(windows.oauthSecurityEventsDays),
		oauthTokens: before(windows.oauthTokenGraceDays),
		oauthCodes: before(windows.oauthCodeGraceDays),
		scheduledTaskRuns: before(windows.scheduledTaskRunsMinDays),
		scheduledTaskRunsKeepLatest: windows.scheduledTaskRunsKeepLatest,
		orphans: before(TABLE_RETENTION.orphanGraceDays),
	};
}

/**
 * The cutoff for one scheduled task's runs: strictly older than both the age cutoff and the
 * `keepLatest`-th newest run. With fewer runs than that there is no boundary and nothing goes.
 */
export function scheduledTaskRunCutoff(
	ageCutoff: string,
	keepBoundaryCreatedAt: string | null | undefined,
): string | null {
	if (!keepBoundaryCreatedAt) return null;
	return keepBoundaryCreatedAt < ageCutoff ? keepBoundaryCreatedAt : ageCutoff;
}
