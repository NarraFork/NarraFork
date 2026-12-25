import { type Context, Hono, type Next } from "hono";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { cpuProfileSchema, memoryReportSchema } from "../lib/validators/diagnostics";
import { requireAdmin, requireDiagnosticsAdmin, requireSessionAuth } from "../middleware/auth";
import { cpuProfiler } from "../services/cpu-profiler";
import { mainThreadProfiler } from "../services/main-thread-profiler";
import { collectMemoryReport } from "../services/memory-diagnostics";

const MAX_BODY_BYTES = 1024;

function bodyTooLarge() {
	return new AppError("Request body too large", 413, "PAYLOAD_TOO_LARGE");
}

async function readBody(request: Request): Promise<unknown> {
	if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) throw bodyTooLarge();
	if (!request.body) return {};

	const reader = request.body.getReader();
	const bytes = new Uint8Array(MAX_BODY_BYTES);
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (size + value.byteLength > MAX_BODY_BYTES) {
				void reader.cancel().catch(() => {});
				throw bodyTooLarge();
			}
			bytes.set(value, size);
			size += value.byteLength;
		}
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
		return text.trim() ? JSON.parse(text) : {};
	} catch (error) {
		if (request.signal.aborted) throw new DOMException("Request aborted", "AbortError");
		if (error instanceof AppError) throw error;
		throw new ValidationError("Request body must be valid JSON");
	} finally {
		reader.releaseLock();
	}
}

const noStore = async (c: Context, next: Next) => {
	c.header("Cache-Control", "private, no-store");
	await next();
};

/**
 * Mounted before the global session gate (`app.ts`), so each route names its own. The reports are
 * read from this process's memory and stay open to a known administrator while the database is
 * locked (`requireDiagnosticsAdmin`); anything that changes state takes the ordinary gate.
 */
export const diagnosticsRoutes = new Hono();

diagnosticsRoutes.post("/cpu-profile", noStore, requireDiagnosticsAdmin, async (c) => {
	const input = cpuProfileSchema.safeParse(await readBody(c.req.raw));
	if (!input.success) throw new ValidationError("Invalid CPU profile options");

	const profile = await cpuProfiler.capture(input.data.durationMs, c.req.raw.signal);
	c.header("Content-Disposition", `attachment; filename="cpu-${Date.now()}.cpuprofile"`);
	return c.json(profile);
});

/** Where the process's private memory is: threads, caches, sessions, allocator. */
diagnosticsRoutes.post("/memory", noStore, requireDiagnosticsAdmin, async (c) => {
	const input = memoryReportSchema.safeParse(await readBody(c.req.raw));
	if (!input.success) throw new ValidationError("Invalid memory report options");
	return c.json(await collectMemoryReport({ ...input.data, signal: c.req.raw.signal }));
});

/** Main-thread profiler report: stalls, where busy time went, and whether it is running. */
diagnosticsRoutes.get("/main-thread", noStore, requireDiagnosticsAdmin, (c) =>
	c.json(mainThreadProfiler.snapshot()),
);

/** One stall's samples as a .cpuprofile (Chrome DevTools, speedscope). */
diagnosticsRoutes.get("/main-thread/stalls/:id/profile", noStore, requireDiagnosticsAdmin, (c) => {
	const id = c.req.param("id") ?? "";
	const profile = /^s[0-9a-z]{1,12}$/.test(id) ? mainThreadProfiler.stallProfile(id) : null;
	if (!profile) throw new NotFoundError("Main-thread stall profile", id);
	c.header("Content-Disposition", `attachment; filename="main-thread-stall-${id}.cpuprofile"`);
	return c.json(profile);
});

/** Forget recorded stalls and counters, to measure from a clean start. */
diagnosticsRoutes.delete("/main-thread", noStore, requireSessionAuth, requireAdmin, (c) => {
	mainThreadProfiler.reset();
	return c.json({ ok: true });
});

/**
 * GET /api/storage/database/lock-diagnostics — What the server knows about lock contention since
 * it started: the write-lock probe's verdict, retry loops that gave up, lock errors no retry
 * handled, and the other programs that have the database open now. For pasting into a bug report.
 */
export const databaseLockDiagnosticsRoutes = new Hono();
databaseLockDiagnosticsRoutes.get(
	"/lock-diagnostics",
	noStore,
	requireDiagnosticsAdmin,
	async (c) => {
		const { collectDatabaseLockDiagnostics } =
			await import("../services/database-lock-diagnostics");
		return c.json(await collectDatabaseLockDiagnostics());
	},
);
