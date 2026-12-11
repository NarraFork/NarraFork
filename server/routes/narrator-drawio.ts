/**
 * draw.io 画布会话的 HTTP 面。
 *
 * 主要消费者是前端面板：它读状态、回传用户手改、上报选区、列版本、恢复版本。
 * 只有 `POST …/state` 有并发语义（409 冲突体），其余都是无条件操作。
 *
 * 请求体一律走有界读取：面板可能带着一整份 XML 过来，不能依赖 Content-Length
 * 的诚实程度。
 */

import { type Context, Hono } from "hono";
import {
	closeSession,
	createSession,
	getSessionState,
	listSessions,
	listVersions,
	restoreVersion,
	setSelection,
	setUserState,
} from "../lib/drawio/session";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { requireNarratorAccess } from "../lib/narrator-access";
import {
	DRAWIO_REQUEST_BODY_LIMIT,
	drawioCreateSessionSchema,
	drawioSelectionUpdateSchema,
	drawioStateUpdateSchema,
} from "../lib/validators/drawio";

export const narratorDrawioRoutes = new Hono();

/**
 * 有界 JSON 读取。
 *
 * 与 `narrator-manual-resources.ts` 同款实现：逐块读进固定缓冲，超限立刻 413，
 * 不用 `c.req.json()`（它没有上限）。
 */
async function readBoundedJson(c: Context): Promise<unknown> {
	const reader = c.req.raw.body?.getReader();
	if (!reader) throw new ValidationError("A JSON request body is required");
	const bytes = new Uint8Array(DRAWIO_REQUEST_BODY_LIMIT);
	let size = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			if (chunk.value.byteLength > bytes.length - size) {
				void reader.cancel().catch(() => {});
				throw new AppError(
					`The request body is larger than ${DRAWIO_REQUEST_BODY_LIMIT} bytes`,
					413,
					"REQUEST_TOO_LARGE",
				);
			}
			bytes.set(chunk.value, size);
			size += chunk.value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
	} catch {
		throw new ValidationError("The request body must be valid JSON");
	}
}

// ── 会话列表与新建 ────────────────────────────────────────────────────────────

narratorDrawioRoutes.get("/:id/drawio-sessions", async (c) => {
	const narratorId = c.req.param("id");
	await requireNarratorAccess(c, narratorId, "read");
	return c.json({ sessions: await listSessions(narratorId) });
});

narratorDrawioRoutes.post("/:id/drawio-sessions", async (c) => {
	const narratorId = c.req.param("id");
	await requireNarratorAccess(c, narratorId, "write");
	const parsed = drawioCreateSessionSchema.safeParse(await readBoundedJson(c));
	if (!parsed.success)
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid canvas session");
	c.req.raw.signal.throwIfAborted();
	const summary = await createSession(narratorId, { ...parsed.data, source: "panel" });
	return c.json(summary, 201);
});

// ── 单会话读写 ────────────────────────────────────────────────────────────────

narratorDrawioRoutes.get("/:id/drawio-sessions/:sessionId", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	await requireNarratorAccess(c, narratorId, "read");
	const state = await getSessionState(narratorId, sessionId);
	if (!state) throw new NotFoundError("DrawioSession", sessionId);
	return c.json(state);
});

narratorDrawioRoutes.post("/:id/drawio-sessions/:sessionId/state", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	await requireNarratorAccess(c, narratorId, "write");
	const parsed = drawioStateUpdateSchema.safeParse(await readBoundedJson(c));
	if (!parsed.success)
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid canvas state");
	c.req.raw.signal.throwIfAborted();
	const result = await setUserState(narratorId, sessionId, parsed.data);
	if (result.ok) {
		return c.json({ revision: result.revision, changedCellIds: result.changedCellIds });
	}
	if (result.reason === "not_found") throw new NotFoundError("DrawioSession", sessionId);
	if (result.reason === "invalid") {
		throw new ValidationError(result.error ?? "The canvas state was rejected");
	}
	// stale / user_edited：服务端版本才是真相，面板据此放弃自己那份并重载。
	return c.json({ revision: result.revision ?? 0, updatedBy: result.updatedBy ?? "agent" }, 409);
});

narratorDrawioRoutes.patch("/:id/drawio-sessions/:sessionId/selection", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	await requireNarratorAccess(c, narratorId, "write");
	const parsed = drawioSelectionUpdateSchema.safeParse(await readBoundedJson(c));
	if (!parsed.success)
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid selection");
	// best-effort：选中只是给 agent 的提示，落空不该让面板报错。
	const applied = await setSelection(narratorId, sessionId, parsed.data.cellIds);
	return c.json({ ok: applied });
});

// ── 版本 ──────────────────────────────────────────────────────────────────────

narratorDrawioRoutes.get("/:id/drawio-sessions/:sessionId/versions", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	await requireNarratorAccess(c, narratorId, "read");
	const versions = await listVersions(narratorId, sessionId);
	if (!versions) throw new NotFoundError("DrawioSession", sessionId);
	return c.json({ versions });
});

narratorDrawioRoutes.post(
	"/:id/drawio-sessions/:sessionId/versions/:versionId/restore",
	async (c) => {
		const narratorId = c.req.param("id");
		const sessionId = c.req.param("sessionId");
		const versionId = c.req.param("versionId");
		await requireNarratorAccess(c, narratorId, "write");
		c.req.raw.signal.throwIfAborted();
		const result = await restoreVersion(narratorId, sessionId, versionId);
		if (result.ok) {
			return c.json({ revision: result.revision, changedCellIds: result.changedCellIds });
		}
		if (result.reason === "not_found") throw new NotFoundError("DrawioSession", sessionId);
		throw new ValidationError(result.error ?? `Unknown version "${versionId}"`);
	},
);

// ── 关闭 ──────────────────────────────────────────────────────────────────────

narratorDrawioRoutes.delete("/:id/drawio-sessions/:sessionId", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	await requireNarratorAccess(c, narratorId, "write");
	const closed = await closeSession(narratorId, sessionId);
	if (!closed) throw new NotFoundError("DrawioSession", sessionId);
	return c.json({ ok: true });
});
