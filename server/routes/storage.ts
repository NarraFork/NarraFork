import { unsupportedDatabaseIntegrityState } from "@shared/database-integrity";
import { isStorageCategoryKey, type StorageCategoryKey } from "@shared/storage-categories";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod/v4";
import { diskSafetySettings, diskSpaceMonitor } from "../lib/disk-safety";
import { AppError } from "../lib/errors";
import { getNarraforkHome } from "../lib/narrafork-home";
import { requireAdmin } from "../middleware/auth";
import {
	databaseCleanupService,
	DEFAULT_TOOL_CALL_PAYLOAD_DAYS,
} from "../services/database-cleanup-service";
import {
	blockBackfillStatus,
	setBlockBackfillPaused,
	startProjectionJob,
	stopProjectionJobs,
} from "../services/narrator-block-backfill";
import {
	cancelSessionCleanup,
	getSessionCleanupJob,
	startSessionCleanup,
} from "../services/session-cleanup-job";
import {
	cancelStorageScan,
	getStorageScanJob,
	startStorageScan,
} from "../services/storage-scan-job";
import { storageService } from "../services/storage-service";
import { storageHistoryRoutes } from "./storage-history";

export const storageRoutes = new Hono();
storageRoutes.route("/database/history", storageHistoryRoutes);

const scanSelectionSchema = z.object({
	// Names, not an enum: a page open from before a category was removed may still send it.
	categories: z.array(z.string().min(1).max(64)).min(1).max(64).optional(),
});

/**
 * A scan start/cancel body: `categories` omitted means every category; named categories this
 * server no longer has are dropped (a stale page), and a selection naming none it has selects
 * nothing (`none`), never everything. Null for a malformed body.
 */
export function parseStorageScanSelection(
	body: unknown,
): { categories?: StorageCategoryKey[]; none: boolean } | null {
	const parsed = scanSelectionSchema.safeParse(body ?? {});
	if (!parsed.success) return null;
	const named = parsed.data.categories;
	if (!named) return { none: false };
	const categories = named.filter(isStorageCategoryKey);
	return categories.length > 0 ? { categories, none: false } : { none: true };
}

/**
 * POST /api/storage/scan/start — Kick off category scans as server-side background work
 * (admin only). Omit `categories` to start every category. They run together; a category
 * that is already running is left alone (`started` is false only when nothing new began).
 * Scanning is decoupled from the HTTP connection.
 */
storageRoutes.post("/scan/start", requireAdmin, async (c) => {
	const body = await c.req.json().catch(() => ({}));
	const selection = parseStorageScanSelection(body);
	if (!selection) return c.json({ error: "Invalid scan request" }, 400);
	if (selection.none) return c.json({ started: false, state: getStorageScanJob() });
	const { started, state } = startStorageScan({ categories: selection.categories });
	return c.json({ started, state });
});

/**
 * GET /api/storage/scan/status — Poll every category job (admin only).
 */
storageRoutes.get("/scan/status", requireAdmin, (c) => {
	return c.json({ state: getStorageScanJob() });
});

/**
 * POST /api/storage/scan/cancel — Abort running category scans (admin only).
 * Omit `categories` to abort every running category.
 */
storageRoutes.post("/scan/cancel", requireAdmin, async (c) => {
	const body = await c.req.json().catch(() => ({}));
	const selection = parseStorageScanSelection(body);
	if (!selection) return c.json({ error: "Invalid scan request" }, 400);
	if (selection.none) return c.json({ state: getStorageScanJob() });
	// Awaited: `abort()` alone leaves the category at `running`, so the response would
	// report the very status the caller just cancelled. The service waits (briefly,
	// bounded) for those categories to reach a terminal state before answering.
	return c.json({ state: await cancelStorageScan({ categories: selection.categories }) });
});

/**
 * GET /api/storage/blocks/backfill — Progress of the background block jobs that convert
 * older messages to block storage and check converted ones (admin only).
 */
storageRoutes.get("/blocks/backfill", requireAdmin, (c) => {
	return c.json({ status: blockBackfillStatus() });
});

const backfillPauseSchema = z.object({ paused: z.boolean() });

/**
 * POST /api/storage/blocks/backfill/pause — Pause (`{ paused: true }`) or resume the block
 * jobs (admin only). Resuming restarts them from their saved position.
 */
storageRoutes.post("/blocks/backfill/pause", requireAdmin, async (c) => {
	const parsed = backfillPauseSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) return c.json({ error: "Invalid pause request" }, 400);
	return c.json({ status: setBlockBackfillPaused(parsed.data.paused) });
});

const projectionSchema = z.object({ action: z.enum(["clear", "restore", "stop"]) });

/**
 * POST /api/storage/blocks/projection — Start the job that drops verified messages'
 * duplicate `content_json` (`clear`, needs `narratorBlocks.compactJson`), the one that
 * writes it back (`restore`, needs the switch off), or stop either (admin only). 409 when
 * what the job needs is missing; the status names it.
 */
storageRoutes.post("/blocks/projection", requireAdmin, async (c) => {
	const parsed = projectionSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) return c.json({ error: "Invalid projection request" }, 400);
	const { action } = parsed.data;
	return c.json({ status: action === "stop" ? stopProjectionJobs() : startProjectionJob(action) });
});

/**
 * GET /api/storage/disk-space — Free and total bytes of the volume holding the data directory
 * (admin only): the disk guard's own cached, time-limited statfs, never a scan. `space` is null
 * when the volume cannot be read.
 */
storageRoutes.get("/disk-space", requireAdmin, async (c) => {
	const { space } = await diskSpaceMonitor.assess(getNarraforkHome(), {
		...diskSafetySettings(),
		// The probe answers nothing while the guard is off, and the page still shows the space.
		mode: "warn",
	});
	return c.json({
		space: space && { freeBytes: space.freeBytes, totalBytes: space.totalBytes },
	});
});

/**
 * GET /api/storage/cached — Return cached scan result if available (admin only).
 */
storageRoutes.get("/cached", requireAdmin, (c) => {
	const cached = storageService.getCachedScanResult();
	if (!cached) {
		return c.json({ cached: false });
	}
	return c.json({ cached: true, data: cached });
});

const cleanupTargetSchema = z.object({
	target: z.enum(["uploads", "chatAttachments", "shares", "worktrees", "containers"]),
});

const databaseCleanupTargetSchema = z.enum([
	"archivedSessions",
	"staleSessions",
	"toolCallPayloads",
]);

const databasePreviewSchema = z.object({
	target: databaseCleanupTargetSchema,
	olderThanDays: z.coerce.number().int().positive().max(3650).optional(),
	sampleLimit: z.coerce.number().int().min(0).max(25).optional(),
	// Sessions only: false answers at once with the plan, without measuring sizes.
	statistics: z.boolean().optional(),
});

const databaseCleanupSchema = z.object({
	target: databaseCleanupTargetSchema,
	olderThanDays: z.coerce.number().int().positive().max(3650).optional(),
});

/**
 * POST /api/storage/cleanup — Execute cleanup for a specific target (admin only).
 */
storageRoutes.post("/cleanup", requireAdmin, async (c) => {
	const body = await c.req.json();
	const parsed = cleanupTargetSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid target" }, 400);
	}

	const { target } = parsed.data;

	switch (target) {
		case "uploads": {
			const result = await storageService.cleanupOrphanedUploads();
			return c.json({ ok: true, ...result });
		}
		case "chatAttachments": {
			const result = await storageService.cleanupOrphanedChatAttachments();
			return c.json({ ok: true, ...result });
		}
		case "shares": {
			const result = await storageService.cleanupAllShares();
			return c.json({ ok: true, ...result });
		}
		case "worktrees": {
			// Older pages still offer this button. Worktrees are only removed one by one, from a session.
			return c.json({ ok: true, removed: 0, freedBytes: 0 });
		}
		case "containers": {
			const result = await storageService.pruneContainerImages();
			return c.json({ ok: true, ...result });
		}
	}
});

/**
 * POST /api/storage/database/preview — Preview database cleanup candidates (admin only).
 */
storageRoutes.post("/database/preview", requireAdmin, async (c) => {
	const body = await c.req.json().catch(() => ({}));
	const parsed = databasePreviewSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid database cleanup preview request" }, 400);
	}
	if (parsed.data.target === "toolCallPayloads") {
		// Match the legacy cleanup redirect: previews also use the marker-aware read worker.
		const { getStorageHistoryService } = await import("../services/storage-history-runtime");
		const days = parsed.data.olderThanDays ?? DEFAULT_TOOL_CALL_PAYLOAD_DAYS;
		const cutoffAt = new Date(Date.now() - days * 86_400_000).toISOString();
		const preview = await getStorageHistoryService().preview(
			"toolCallPayloads",
			cutoffAt,
			c.req.raw.signal,
		);
		return c.json({ preview });
	}
	const result = await databaseCleanupService.previewCleanup(parsed.data.target, {
		olderThanDays: parsed.data.olderThanDays,
		sampleLimit: parsed.data.sampleLimit,
		statistics: parsed.data.statistics,
		signal: c.req.raw.signal,
	});
	return c.json(result);
});

/**
 * POST /api/storage/database/cleanup — Start a database cleanup job (admin only). Answers 202
 * with the job at once; the cleanup goes on when the page is closed.
 */
storageRoutes.post("/database/cleanup", requireAdmin, async (c) => {
	const body = await c.req.json().catch(() => ({}));
	const parsed = databaseCleanupSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid database cleanup request" }, 400);
	}
	if (parsed.data.target === "toolCallPayloads") {
		// Older clients enter the same bounded, marker-aware cleanup path as the new UI.
		const { getStorageHistoryService } = await import("../services/storage-history-runtime");
		const days = parsed.data.olderThanDays ?? DEFAULT_TOOL_CALL_PAYLOAD_DAYS;
		const cutoffAt = new Date(Date.now() - days * 86_400_000).toISOString();
		const job = await getStorageHistoryService().start("toolCallPayloads", cutoffAt);
		return c.json({ job }, 202);
	}
	return c.json(startSessionCleanup(parsed.data.target, parsed.data.olderThanDays), 202);
});

/**
 * GET /api/storage/database/session-cleanup — The running or last session cleanup of this server
 * process, or null (admin only).
 */
storageRoutes.get("/database/session-cleanup", requireAdmin, (c) => {
	return c.json({ job: getSessionCleanupJob() });
});

/**
 * POST /api/storage/database/session-cleanup/cancel — Stop the running session cleanup after the
 * session it is deleting (admin only).
 */
storageRoutes.post("/database/session-cleanup/cancel", requireAdmin, (c) => {
	return c.json({ job: cancelSessionCleanup() });
});

/**
 * POST /api/storage/database/legacy-request-dumps/clear — Clear request dumps an upgrade kept
 * when it deferred migration 0207's column rewrites (admin only).
 */
storageRoutes.post("/database/legacy-request-dumps/clear", requireAdmin, async (c) => {
	const result = await databaseCleanupService.clearLegacyRequestDumps();
	storageService.invalidateStorageCache();
	return c.json(result);
});

const integrityStartSchema = z.strictObject({ mode: z.enum(["quick", "full"]) });
const integrityCancelSchema = z.strictObject({ id: z.string().min(1).max(128).regex(/^\S+$/) });

export function createDatabaseIntegrityRoutes(backend?: "sqlite" | "postgres") {
	const routes = new Hono();
	const isSqlite = async () =>
		(backend ?? (await import("../db")).activeDatabaseBackend) === "sqlite";
	routes.use("*", requireAdmin);
	routes.get("/status", async (c) => {
		if (!(await isSqlite())) return c.json({ state: unsupportedDatabaseIntegrityState });
		const { getDatabaseIntegrityState } = await import("../db/integrity-check");
		return c.json({ state: getDatabaseIntegrityState() });
	});
	// Refuse writes before reading the body or importing the SQLite probe.
	routes.on("POST", ["/start", "/cancel"], async (_c, next) => {
		if (!(await isSqlite())) {
			throw new AppError(
				"Database integrity checks require SQLite",
				501,
				"DATABASE_INTEGRITY_UNSUPPORTED",
			);
		}
		await next();
	});
	const limit = bodyLimit({
		maxSize: 1024,
		onError: (c) => c.json({ error: "Integrity check request is too large" }, 413),
	});
	routes.post("/start", limit, async (c) => {
		const parsed = integrityStartSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Invalid integrity check mode" }, 400);
		const { startDatabaseIntegrityCheck } = await import("../db/integrity-check");
		return c.json({ state: startDatabaseIntegrityCheck(parsed.data.mode) });
	});
	routes.post("/cancel", limit, async (c) => {
		const parsed = integrityCancelSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: "Invalid integrity check id" }, 400);
		const { cancelDatabaseIntegrityCheck } = await import("../db/integrity-check");
		return c.json({ state: cancelDatabaseIntegrityCheck(parsed.data.id) });
	});
	return routes;
}

storageRoutes.route("/database/integrity", createDatabaseIntegrityRoutes());

/**
 * POST /api/storage/database/vacuum — Run SQLite VACUUM to release reusable free pages.
 *
 * This is a deliberate service-wide maintenance window, not ordinary CRUD: the
 * administrator explicitly confirms it, and normal HTTP/WS/Agent activity may pause
 * until the synchronous database rebuild finishes.
 */
storageRoutes.post("/database/vacuum", requireAdmin, async (c) => {
	// Keep this synchronous by design. `requireAdmin` plus explicit UI confirmation
	// make the availability trade-off intentional; do not move it to a worker or hide
	// it behind a generic capability fallback unless the maintenance-window contract
	// changes. The service serializes VACUUM behind its maintenance lock and checkpoints
	// the WAL before and after so reusable pages are returned to disk.
	const result = await databaseCleanupService.vacuumDatabase();
	storageService.invalidateStorageCache();
	return c.json(result);
});
