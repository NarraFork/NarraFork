/**
 * "The database is busy" as a typed error, and a record of where lock errors still happen.
 *
 * WHY
 * ---
 * A write that loses the SQLite write lock to another connection fails with the driver text
 * "database is locked" (or, behind Drizzle, `Failed query: <SQL>`). Before this module that text
 * went straight to the user: as an HTTP 500, as the narrator's error message, as a tool row's
 * output. It names neither what failed nor what to do, and the Drizzle form leaks the statement.
 *
 * Three things live here:
 *
 *   - {@link DbBusyError}: what `withDbRetry` (`lib/db-resilience.ts`) throws once its time
 *     budget for lock errors is spent, and what the HTTP handler and the agent loop turn any
 *     remaining raw lock error into. It is a catalog error (`DB_BUSY`), so every surface shows
 *     localized text and never the driver's.
 *   - The retry scope: `withDbRetry` runs each attempt inside it, so a lock error raised in a
 *     transaction can tell whether a retry loop will handle it.
 *   - {@link recordDbLockError}: a counter and a rate-limited structured log of lock errors
 *     OUTSIDE any retry scope, with the code, the wait and the call site, so the owner can see
 *     which writes still hit the lock. Retried attempts are logged by `withDbRetry` itself.
 *   - {@link noticeDbLockContention}: tells the write-lock probe (`db/write-lock-probe.ts`) that a
 *     write lost the lock, so it can report how long the lock stayed held and by whom.
 *
 * Nothing here retries, waits or touches a connection; the time budget is the retry loop's.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
	type DatabaseLockErrorSource,
	type DatabaseLockErrorStat,
	type DatabaseLockGiveUp,
	type DatabaseLockVerdict,
	UNKNOWN_LOCK_SITE,
} from "@shared/database-lock-diagnostics";
import { ERROR_CATALOG, type ErrorMessageCode, renderErrorMessage } from "@shared/error-catalog";
import { sqliteLockCode } from "./db-worker/failure";
import { AppError } from "./errors";
import { logger } from "./logger";

/** Seconds a client should wait before retrying a request that failed with `DB_BUSY`. */
export const DB_BUSY_RETRY_AFTER_SECONDS = 2;

/** Operation tags are internal identifiers, never paths or free-form error text. */
const SAFE_OPERATION = /^[a-zA-Z0-9_.:-]{1,96}$/;

export function safeDbOperationLabel(label: string | undefined): string {
	return label && SAFE_OPERATION.test(label) ? label : "db_operation";
}

/**
 * Who held the write lock when a retry loop gave up, as the write-lock probe
 * (`db/write-lock-probe.ts`) saw it: `outside_this_process` when it was held with no in-process
 * writer busy, the time it was seen held, and, when `lsof` could list them, the other processes
 * that had the database open. Internal names and process names only, never paths.
 */
export type DbLockVerdict = DatabaseLockVerdict;

/** The catalog sentence for a give-up: plain `DB_BUSY` unless the probe knows who held the lock. */
function busyMessage(verdict: DbLockVerdict | undefined): {
	messageCode: ErrorMessageCode;
	messageParams?: Record<string, string | number>;
} {
	if (!verdict) return { messageCode: "DB_BUSY" };
	const heldSeconds = verdict.heldMs / 1000;
	const seconds =
		heldSeconds < 10 ? Math.max(0.1, Math.round(heldSeconds * 10) / 10) : Math.round(heldSeconds);
	if (verdict.holder === "in_process_writer" && verdict.inProcessWriters.length > 0)
		return {
			messageCode: "DB_BUSY_HELD_IN_PROCESS",
			messageParams: { seconds, writers: verdict.inProcessWriters.join(", ") },
		};
	if (verdict.holder === "outside_this_process" && verdict.processes?.length)
		return {
			messageCode: "DB_BUSY_HELD_BY_PROGRAMS",
			messageParams: {
				seconds,
				programs: verdict.processes.map((p) => `${p.command} (pid ${p.pid})`).join(", "),
			},
		};
	if (verdict.holder === "outside_this_process")
		return { messageCode: "DB_BUSY_HELD_OUTSIDE", messageParams: { seconds } };
	return { messageCode: "DB_BUSY" };
}

/**
 * A database operation kept failing on lock contention and gave up.
 *
 * The write it wraps was rolled back (each attempt is a whole transaction), so nothing
 * half-saved remains and the caller may try again later. `message` is the catalog's English
 * sentence, never the driver text; the original error is kept on `cause` for logs only.
 */
export class DbBusyError extends AppError {
	/** The internal operation tag, e.g. `insertMessageRef`. */
	readonly operation: string;
	/** Attempts made, including the first. */
	readonly attempts: number;
	/** Time from the first attempt to giving up. */
	readonly elapsedMs: number;
	/** The SQLite lock code of the last failure, e.g. `SQLITE_BUSY`. */
	readonly sqliteCode: string | undefined;
	/** Who held the lock, when the write-lock probe knew; it picks the message's wording. */
	readonly lockHolder: DbLockVerdict | undefined;

	constructor(
		options: {
			operation?: string;
			attempts?: number;
			elapsedMs?: number;
			sqliteCode?: string;
			lockHolder?: DbLockVerdict;
			cause?: unknown;
		} = {},
	) {
		const { messageCode, messageParams } = busyMessage(options.lockHolder);
		const entry = ERROR_CATALOG[messageCode];
		super(renderErrorMessage(messageCode, messageParams), entry.status, entry.code, {
			messageCode,
			messageParams,
		});
		this.name = "DbBusyError";
		this.operation = safeDbOperationLabel(options.operation);
		this.attempts = options.attempts ?? 1;
		this.elapsedMs = options.elapsedMs ?? 0;
		this.sqliteCode = options.sqliteCode;
		this.lockHolder = options.lockHolder;
		if (options.cause !== undefined) {
			Object.defineProperty(this, "cause", {
				value: options.cause,
				enumerable: false,
				configurable: true,
				writable: true,
			});
		}
	}
}

export function isDbBusyError(error: unknown): error is DbBusyError {
	return error instanceof DbBusyError;
}

// ─── Retry scope ──────────────────────────────────────────────────────────────

export interface DbRetryScope {
	readonly operation: string;
	readonly attempt: number;
}

const retryScope = new AsyncLocalStorage<DbRetryScope>();

/** Run one retry attempt so lock errors inside it are known to be handled by a retry loop. */
export function runInDbRetryScope<T>(scope: DbRetryScope, fn: () => T): T {
	return retryScope.run(scope, fn);
}

/** The retry attempt the current code runs in, if any. */
export function currentDbRetryScope(): DbRetryScope | undefined {
	return retryScope.getStore();
}

// ─── Named call sites ─────────────────────────────────────────────────────────

const siteScope = new AsyncLocalStorage<string>();

/**
 * Run `fn` under a stable name for lock diagnostics. Release builds are minified without source
 * maps, so the stack cannot name the call site there; a lock error raised inside `fn` outside any
 * retry loop is recorded under this name instead. Names follow the operation-label rule.
 */
export function runAtDbSite<T>(site: string, fn: () => T): T {
	return siteScope.run(safeDbOperationLabel(site), fn);
}

// ─── Contention listener ──────────────────────────────────────────────────────

/** Operation tags and repository call sites, never free-form text. */
const SAFE_SITE = /^[a-zA-Z0-9_.:/-]{1,160}$/;

let contentionListener: ((operation: string) => void) | undefined;

/** Install (or with undefined, remove) the one listener told about every lock error. */
export function setDbLockContentionListener(
	listener: ((operation: string) => void) | undefined,
): void {
	contentionListener = listener;
}

let holderSnapshot: (() => Record<string, unknown> | undefined) | undefined;

/**
 * Install (or with undefined, remove) what {@link dbLockHolderSnapshot} reads: the write-lock
 * probe's current or latest verdict (`db/write-lock-probe-runtime.ts`).
 */
export function setDbLockHolderSnapshotProvider(
	provider: (() => Record<string, unknown> | undefined) | undefined,
): void {
	holderSnapshot = provider;
}

/** Who held the write lock, as far as the probe knows now; undefined when it knows nothing. */
export function dbLockHolderSnapshot(): Record<string, unknown> | undefined {
	try {
		return holderSnapshot?.();
	} catch {
		return undefined;
	}
}

/** The retry loop asking: how long ago its first attempt failed, to match the probe's episode. */
export interface DbLockVerdictRequest {
	readonly startedAgoMs: number;
}

let verdictProvider:
	((request: DbLockVerdictRequest) => Promise<DbLockVerdict | undefined>) | undefined;

/**
 * Install (or with undefined, remove) what {@link describeDbLockHolder} reads: the write-lock
 * probe's verdict, with the other processes listed when another program held the lock.
 */
export function setDbLockVerdictProvider(
	provider: ((request: DbLockVerdictRequest) => Promise<DbLockVerdict | undefined>) | undefined,
): void {
	verdictProvider = provider;
}

/**
 * Who held the lock, for a retry loop that is giving up. Undefined when no probe runs here (a
 * worker thread), it did not sample this loop's contention, or it failed. Never throws.
 */
export async function describeDbLockHolder(
	request: DbLockVerdictRequest,
): Promise<DbLockVerdict | undefined> {
	try {
		return await verdictProvider?.(request);
	} catch {
		return undefined;
	}
}

let retryAttemptWait: (() => (() => void) | undefined) | undefined;

/**
 * Install (or with undefined, remove) the main connection's short lock wait for retry attempts
 * (`db/retry-attempt-wait.ts`). A function that applies it and returns the undo.
 */
export function setDbRetryAttemptWait(apply: (() => (() => void) | undefined) | undefined): void {
	retryAttemptWait = apply;
}

/**
 * Shorten the main connection's `busy_timeout` for one retry attempt; call the returned undo
 * once the attempt's synchronous part has run. Undefined when nothing was changed (no main
 * connection on this thread, or it already waits less). Never throws.
 */
export function shortenDbWaitForRetryAttempt(): (() => void) | undefined {
	try {
		return retryAttemptWait?.();
	} catch {
		return undefined;
	}
}

/** A retry loop that spent its budget, for the lock diagnostics an admin can copy. */
export type DbBusyGiveUp = DatabaseLockGiveUp;

const MAX_RECENT_GIVE_UPS = 20;
const recentGiveUps: DbBusyGiveUp[] = [];

/** Remember a give-up; only the newest {@link MAX_RECENT_GIVE_UPS} are kept. Never throws. */
export function recordDbBusyGiveUp(giveUp: DbBusyGiveUp): void {
	try {
		recentGiveUps.push(giveUp);
		if (recentGiveUps.length > MAX_RECENT_GIVE_UPS) recentGiveUps.shift();
	} catch {
		// Diagnostics never throw.
	}
}

/** Give-ups since start, newest first. */
export function getRecentDbBusyGiveUps(): DbBusyGiveUp[] {
	return [...recentGiveUps].reverse();
}

export function resetDbBusyGiveUpsForTests(): void {
	recentGiveUps.length = 0;
}

/**
 * A write lost the lock: `withDbRetry` calls this for each failed attempt, and
 * {@link recordDbLockError} for each lock error outside a retry loop. Never throws.
 */
export function noticeDbLockContention(operation: string): void {
	try {
		// A repository call site (`server/x.ts:12`) is an internal identifier too.
		contentionListener?.(SAFE_SITE.test(operation) ? operation : "db_operation");
	} catch {
		// Diagnostics never throw.
	}
}

// ─── Lock errors outside a retry loop ─────────────────────────────────────────

export type DbLockErrorSource = DatabaseLockErrorSource;
export type DbLockErrorStat = DatabaseLockErrorStat;

type Writable<T> = { -readonly [Key in keyof T]: T[Key] };
interface StatEntry extends Writable<DbLockErrorStat> {
	lastLoggedAt: number;
	suppressed: number;
}

/** Bounded so a pathological stream of distinct sites cannot grow memory without limit. */
const MAX_STAT_KEYS = 256;
/** Each (source, site, code) logs its first error, then at most once per interval. */
export const DB_LOCK_LOG_INTERVAL_MS = 60_000;

const stats = new Map<string, StatEntry>();
/** Errors already counted, so a boundary does not count again what a transaction counted. */
const recorded = new WeakSet<object>();

/** Frames that are database plumbing rather than the code that asked for the write. */
const PLUMBING_FRAME =
	/node_modules|drizzle-orm|server[\\/]lib[\\/]db-busy\.ts|server[\\/]lib[\\/]db-resilience\.ts|server[\\/]db[\\/]immediate-transactions\.ts|server[\\/]lib[\\/]sql-trace\.ts/;
const REPO_FRAME = /(?:^|[\\/(\s])((?:server|shared)[\\/][\w./\\-]{1,160}\.tsx?):(\d{1,6})/;

/**
 * The first repository frame in a stack that is not database plumbing, as
 * `server/services/x.ts:123`. Only the repository-relative path of our own source survives;
 * anything else (a compiled binary's virtual path, a missing stack) reads `unknown`.
 */
export function dbCallSiteFromStack(stack: string | undefined): string {
	if (!stack) return UNKNOWN_LOCK_SITE;
	for (const line of stack.split("\n").slice(0, 40)) {
		if (!line.includes(":") || PLUMBING_FRAME.test(line)) continue;
		const match = REPO_FRAME.exec(line);
		if (match) return `${match[1].replaceAll("\\", "/")}:${match[2]}`;
	}
	return UNKNOWN_LOCK_SITE;
}

/** Where a compiled binary keeps its bundled modules in stack frames. */
const BUNDLE_FRAME = /(?:\$bunfs|~BUN)[\\/]root[\\/]([\w.-]{1,64}):(\d{1,9}):(\d{1,9})/;

/**
 * Up to six frames of a compiled binary's stack as `file:line:column` in its bundle, for a call
 * site {@link dbCallSiteFromStack} cannot name. Only the bundle's own file name survives, never a
 * path on the machine. Mapping them back needs a build of the same commit with a source map.
 */
export function dbBundleFramesFromStack(stack: string | undefined): string[] {
	if (!stack) return [];
	const frames: string[] = [];
	for (const line of stack.split("\n").slice(0, 40)) {
		const match = BUNDLE_FRAME.exec(line);
		if (!match) continue;
		frames.push(`${match[1]}:${match[2]}:${match[3]}`);
		if (frames.length >= 6) break;
	}
	return frames;
}

function markRecorded(error: unknown): void {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
		recorded.add(current);
		current = (current as { cause?: unknown }).cause;
	}
}

function wasRecorded(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
		if (recorded.has(current)) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/** The first stack on the error's `cause` chain, whatever its frames. */
function fullStackOf(error: unknown): string | undefined {
	try {
		let current: unknown = error;
		for (let depth = 0; depth < 4 && current; depth++) {
			const stack = (current as { stack?: unknown }).stack;
			if (typeof stack === "string") return stack;
			current = (current as { cause?: unknown }).cause;
		}
	} catch {
		// Diagnostics never throw.
	}
	return undefined;
}

function stackOf(error: unknown): string | undefined {
	try {
		let current: unknown = error;
		for (let depth = 0; depth < 4 && current; depth++) {
			const stack = (current as { stack?: unknown }).stack;
			if (typeof stack === "string" && dbCallSiteFromStack(stack) !== UNKNOWN_LOCK_SITE)
				return stack;
			current = (current as { cause?: unknown }).cause;
		}
	} catch {
		// Diagnostics never throw.
	}
	return undefined;
}

/**
 * Count and log a lock error that no retry loop is handling. A no-op for anything that is not a
 * lock error, for an error inside a `withDbRetry` attempt (that loop logs its own attempts), and
 * for an error already recorded by an inner layer.
 *
 * Logs carry the source, the call site, the SQLite code, the attempt (always 1: nothing
 * retries here) and the time waited, never the driver text, the statement or its parameters.
 * Never throws.
 */
export function recordDbLockError(
	error: unknown,
	context: { source: DbLockErrorSource; waitMs?: number; now?: number },
): void {
	try {
		if (currentDbRetryScope() !== undefined || wasRecorded(error)) return;
		const code = sqliteLockCode(error, { legacyMessages: true });
		if (!code) return;
		markRecorded(error);
		const callerStack = new Error().stack;
		const errorStack = stackOf(error);
		const label = siteScope.getStore();
		const site = label ?? dbCallSiteFromStack(errorStack ?? callerStack);
		noticeDbLockContention(site === UNKNOWN_LOCK_SITE ? context.source : site);
		const now = context.now ?? Date.now();
		const waitMs =
			context.waitMs !== undefined && Number.isFinite(context.waitMs)
				? Math.round(context.waitMs * 100) / 100
				: null;
		let statSite = site;
		if (!stats.has(`${context.source}|${statSite}|${code}`) && stats.size >= MAX_STAT_KEYS)
			statSite = "overflow";
		const key = `${context.source}|${statSite}|${code}`;
		let entry = stats.get(key);
		if (!entry) {
			entry = {
				source: context.source,
				site: statSite,
				code,
				count: 0,
				lastAt: now,
				maxWaitMs: null,
				lastLoggedAt: Number.NEGATIVE_INFINITY,
				suppressed: 0,
			};
			stats.set(key, entry);
		}
		entry.count++;
		entry.lastAt = now;
		if (waitMs !== null) entry.maxWaitMs = Math.max(entry.maxWaitMs ?? 0, waitMs);
		if (now - entry.lastLoggedAt < DB_LOCK_LOG_INTERVAL_MS) {
			entry.suppressed++;
			return;
		}
		const suppressedSinceLastLog = entry.suppressed;
		entry.lastLoggedAt = now;
		entry.suppressed = 0;
		// A compiled binary's stacks name no source file: keep where in the bundle it happened.
		let frames: string[] = [];
		if (!label && (site === UNKNOWN_LOCK_SITE || !errorStack)) {
			frames = dbBundleFramesFromStack(fullStackOf(error));
			if (frames.length === 0 && site === UNKNOWN_LOCK_SITE)
				frames = dbBundleFramesFromStack(callerStack);
		}
		logger.warn("Database lock error outside retry", {
			source: entry.source,
			site: entry.site,
			code,
			attempt: 1,
			waitMs,
			count: entry.count,
			suppressedSinceLastLog,
			...(frames.length > 0 ? { frames } : {}),
		});
	} catch {
		// A diagnostic failure must not replace the original error.
	}
}

/** Lock errors seen outside a retry loop since start, most frequent first. */
export function getDbLockErrorStats(): DbLockErrorStat[] {
	return [...stats.values()]
		.map(({ source, site, code, count, lastAt, maxWaitMs }) => ({
			source,
			site,
			code,
			count,
			lastAt,
			maxWaitMs,
		}))
		.sort((a, b) => b.count - a.count);
}

export function resetDbLockErrorStatsForTests(): void {
	stats.clear();
}

/**
 * The user-facing form of a database lock failure: the error itself when it already is a
 * {@link DbBusyError}, a new one (with the raw error as `cause`, recorded under `source`) when
 * it is a raw lock error, and undefined for anything else.
 */
export function dbBusyErrorFrom(
	error: unknown,
	source: DbLockErrorSource,
): DbBusyError | undefined {
	if (error instanceof DbBusyError) return error;
	let found: DbBusyError | undefined;
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
		if (current instanceof DbBusyError) {
			found = current;
			break;
		}
		current = (current as { cause?: unknown }).cause;
	}
	if (found) return found;
	const code = sqliteLockCode(error, { legacyMessages: true });
	if (!code) return undefined;
	recordDbLockError(error, { source });
	return new DbBusyError({ operation: source, sqliteCode: code, cause: error });
}

/**
 * The text a failed tool call shows for `error`: the `DB_BUSY` sentence for a lock failure (counted
 * under `tool` unless an inner layer did), the error's own text for anything else.
 *
 * Only an error that carries the SQLite code counts. A tool's error text is not ours: a command, a
 * remote device or an MCP server may report "database is locked" about a database of its own.
 */
export function toolErrorText(error: unknown): string {
	const lock =
		error instanceof DbBusyError || sqliteLockCode(error) !== undefined
			? dbBusyErrorFrom(error, "tool")
			: undefined;
	if (lock) return lock.message;
	return error instanceof Error ? error.message : String(error);
}
