/**
 * `Drawio` — 在共享 draw.io 画布上作画。
 *
 * 设计要点（详见 knowledge/agent/tools/drawio.md）：
 * - 会话是唯一事实源，工具只是它的一层动作面；每次写入都必须带 `base_revision`，
 *   否则会静默覆盖用户手改。
 * - `get(view="compact")` 是模型的默认读法（省 token），`view="xml"` 只在需要
 *   整份替换时使用。
 * - `screenshot` 走和 Browser 截图同一条路径：PNG 进模型上下文 + 生成分享预览，
 *   这样用户能立刻看到成品，模型也能自查重叠与压字。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod/v4";
import {
	DRAWIO_MAX_XML_BYTES,
	DRAWIO_TOOL_ACTIONS,
	type DrawioOperation,
	type DrawioUpdatedBy,
	type DrawioWriteResult,
} from "../../../../shared/drawio";
import { DRAWIO_TOOL_GUIDE_SHORT, getDrawioGuide } from "../../drawio/guide";
import { renderDiagram } from "../../drawio/render";
import {
	applyOperations,
	closeSession,
	createSession,
	getSessionState,
	listSessions,
	listVersions,
	replaceXml,
	restoreVersion,
} from "../../drawio/session";
import { compactCellsToXml, normalizeToMxfile, projectToCompact } from "../../drawio/xml";
import { generateShortId } from "../../id";
import { createShare, getShareDir, SCREENSHOT_PREVIEW_EXPIRY_HOURS } from "../../shares";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";
import { trackFileChange } from "./track-file-change";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const pointSchema = z.object({ x: z.number(), y: z.number() });

const compactCellSchema = z
	.object({
		id: z.string().min(1).max(200).optional(),
		value: z.string().max(4096).optional(),
		style: z.string().max(4096).optional(),
		x: z.number().optional(),
		y: z.number().optional(),
		w: z.number().positive().optional(),
		h: z.number().positive().optional(),
		edge: z.boolean().optional(),
		source: z.string().min(1).max(200).optional(),
		target: z.string().min(1).max(200).optional(),
		points: z.array(pointSchema).max(64).optional(),
		parent: z.string().min(1).max(200).optional(),
	})
	.strict();

const patchSchema = z
	.object({
		value: z.string().max(4096).optional(),
		style: z.string().max(4096).optional(),
		x: z.number().optional(),
		y: z.number().optional(),
		w: z.number().positive().optional(),
		h: z.number().positive().optional(),
		source: z.string().max(200).nullable().optional(),
		target: z.string().max(200).nullable().optional(),
		points: z.array(pointSchema).max(64).optional(),
	})
	.strict();

/**
 * 单个操作。用 `z.union` 而不是 `discriminatedUnion`：四种操作的判别键都是 `op`，
 * 但 union 在失败时能给出「哪个字面量都不匹配」的整体提示，配合下面
 * `formatValidationError` 里的逐项说明，模型更容易一次改对。
 */
const operationSchema = z.union([
	z.object({ op: z.literal("add"), cell: compactCellSchema }).strict(),
	z.object({ op: z.literal("update"), id: z.string().min(1), patch: patchSchema }).strict(),
	z.object({ op: z.literal("delete"), id: z.string().min(1) }).strict(),
	z
		.object({
			op: z.literal("connect"),
			id: z.string().min(1).max(200).optional(),
			source: z.string().min(1),
			target: z.string().min(1),
			value: z.string().max(4096).optional(),
			style: z.string().max(4096).optional(),
		})
		.strict(),
]);

const parameters = z
	.object({
		action: z.enum(DRAWIO_TOOL_ACTIONS),
		session_id: z.string().min(1).max(200).optional(),
		title: z.string().min(1).max(120).optional(),
		xml: z.string().max(DRAWIO_MAX_XML_BYTES).optional(),
		path: z.string().min(1).max(4096).optional(),
		format: z.enum(["drawio", "png", "svg"]).optional(),
		view: z.enum(["compact", "xml"]).optional(),
		base_revision: z.number().int().min(1).optional(),
		operations: z.array(operationSchema).min(1).max(200).optional(),
		max_width: z.number().int().min(200).max(4096).optional(),
		file_path: z.string().min(1).max(4096).optional(),
		version_id: z.string().min(1).max(200).optional(),
	})
	.strict();

type DrawioArgs = z.infer<typeof parameters>;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** 会话缺失时统一给出「有哪些可用会话」，模型不必再单独 list 一次。 */
async function missingSession(ctx: ToolContext, requested: string): Promise<ToolResult> {
	const sessions = await listSessions(ctx.narratorId);
	if (sessions.length === 0) {
		return {
			output: `No draw.io canvas session "${requested}" exists for this narrator, and there are none at all yet. Call with action="create" first.`,
			isError: true,
		};
	}
	const list = sessions
		.slice(0, 10)
		.map((s) => `- ${s.id} — "${s.title}" (revision ${s.revision}, ${s.cellCount} cells)`)
		.join("\n");
	return {
		output: `No draw.io canvas session "${requested}" exists. Available sessions:\n${list}\n\nPass one of these as session_id, or action="create" for a new canvas.`,
		isError: true,
	};
}

/**
 * 把写入失败翻译成模型能直接执行的一句话。
 *
 * 关键是**带上当前 revision**：模型拿到它就能立刻用正确的 base_revision 重试，
 * 而不必再问一次 get。
 */
export function formatWriteFailure(action: string, result: DrawioWriteResult): string {
	if (result.ok) return "";
	const current = result.revision !== undefined ? `current revision is ${result.revision}` : "";
	if (result.reason === "not_found") {
		return `${action} failed: that canvas session no longer exists (it was closed). Use action="list" or action="create".`;
	}
	if (result.reason === "stale") {
		const by = result.updatedBy === "user" ? " (by the user, editing by hand)" : "";
		return `${action} rejected: your base_revision is out of date — ${current}${by}. Call action="get" to read the current canvas, re-apply your change on top of it, then retry with base_revision=${result.revision ?? "?"}. Nothing was written.`;
	}
	if (result.reason === "user_edited") {
		return `${action} rejected: the user has edited this canvas by hand since your last read — ${current}. Call action="get" to see their version, then re-apply your change on top of it with base_revision=${result.revision ?? "?"}. Nothing was written, and their edits are intact.`;
	}
	return `${action} rejected: ${result.error ?? "the request was invalid"}. Nothing was written.`;
}

function describeSessions(
	sessions: readonly Awaited<ReturnType<typeof listSessions>>[number][],
): string {
	if (sessions.length === 0) return "No draw.io canvases yet.";
	return sessions
		.map(
			(s) =>
				`- ${s.id} — "${s.title}" · revision ${s.revision} · ${s.cellCount} cells · ${s.versionCount} versions · last edited by ${s.updatedBy}`,
		)
		.join("\n");
}

function revisionBanner(updatedBy: DrawioUpdatedBy, revision: number): string {
	if (updatedBy === "user") {
		return `revision ${revision} — the USER has edited this canvas by hand since your last write. Read their version below before changing anything; do not overwrite it from memory.`;
	}
	if (updatedBy === "restore") return `revision ${revision} — restored from an earlier version.`;
	return `revision ${revision} — last written by the agent.`;
}

/** 把 PNG/SVG 渲染结果写成工作区文件，并计入文件改动追踪。 */
async function writeRenderedFile(
	ctx: ToolContext,
	absolutePath: string,
	data: Uint8Array,
): Promise<void> {
	await mkdir(dirname(absolutePath), { recursive: true });
	await writeFile(absolutePath, data);
	await trackFileChange(ctx, absolutePath, "write");
}

async function saveSharePreview(
	data: Uint8Array,
	filename: string,
	createBy: string,
): Promise<{ previewUrl: string; shareId: string } | null> {
	try {
		const shareId = generateShortId();
		const shareDir = getShareDir(shareId);
		const filePath = resolve(shareDir, filename);
		await mkdir(shareDir, { recursive: true });
		await writeFile(filePath, data);
		createShare({
			id: shareId,
			originalName: filename,
			storagePath: filePath,
			size: data.length,
			createdBy: createBy,
			expiryHours: SCREENSHOT_PREVIEW_EXPIRY_HOURS,
		});
		return { previewUrl: `/api/shares/${shareId}/preview`, shareId };
	} catch {
		// 分享失败不能把一个已经成功的渲染变成失败：图片仍然进上下文。
		return null;
	}
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function runCreate(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	const summary = await createSession(ctx.narratorId, {
		...(args.title ? { title: args.title } : {}),
		...(args.xml ? { xml: args.xml } : {}),
		source: "agent",
	});
	return {
		output: `Created canvas "${summary.title}" (session_id ${summary.id}, revision ${summary.revision}, ${summary.cellCount} cells).\nAdd cells with action="apply" using base_revision=${summary.revision}.${args.xml ? "" : `\nThe canvas is empty; start from the cheat sheet or call action="guide" for the full reference.`}`,
		metadata: { drawioSessionId: summary.id, revision: summary.revision },
	};
}

async function runImport(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.path) return { output: 'action="import" requires path.', isError: true };
	const absolutePath = resolve(ctx.cwd, args.path);
	let text: string;
	try {
		text = await readFile(absolutePath, "utf8");
	} catch (error) {
		return {
			output: `Could not read "${absolutePath}": ${error instanceof Error ? error.message : String(error)}`,
			isError: true,
		};
	}
	const normalized = normalizeToMxfile(text, { emptyFallback: false });
	if (normalized.ok === false) {
		return {
			output: `"${absolutePath}" is not a usable draw.io document: ${normalized.error}`,
			isError: true,
		};
	}
	const summary = await createSession(ctx.narratorId, {
		...(args.title ? { title: args.title } : { title: basenameTitle(args.path) }),
		xml: normalized.xml,
		source: "import",
	});
	return {
		output: `Imported "${absolutePath}" as canvas "${summary.title}" (session_id ${summary.id}, revision ${summary.revision}, ${summary.cellCount} cells).\nEdit it with action="apply" (base_revision=${summary.revision}) or inspect with action="get".`,
		metadata: {
			drawioSessionId: summary.id,
			revision: summary.revision,
			importedPath: absolutePath,
		},
	};
}

/** 文件名（去扩展名）作为导入会话的标题兜底。 */
function basenameTitle(path: string): string {
	const name = path.split(/[/\\]/).pop() ?? path;
	const dot = name.lastIndexOf(".");
	return (dot > 0 ? name.slice(0, dot) : name).slice(0, 120) || "Imported diagram";
}

async function runGet(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	const sessionId = args.session_id;
	if (!sessionId) {
		const sessions = await listSessions(ctx.narratorId);
		if (sessions.length === 0) {
			return {
				output: 'No draw.io canvases yet. Call action="create" to start one.',
				isError: true,
			};
		}
		if (sessions.length > 1) {
			return {
				output: `session_id is required when more than one canvas exists:\n${describeSessions(sessions)}`,
				isError: true,
			};
		}
		return getState(ctx, sessions[0].id, args.view ?? "compact");
	}
	return getState(ctx, sessionId, args.view ?? "compact");
}

async function getState(
	ctx: ToolContext,
	sessionId: string,
	view: "compact" | "xml",
): Promise<ToolResult> {
	const state = await getSessionState(ctx.narratorId, sessionId);
	if (!state) return missingSession(ctx, sessionId);
	const versions = (await listVersions(ctx.narratorId, sessionId)) ?? [];
	const parts: string[] = [
		`Canvas "${state.title}" — ${revisionBanner(state.updatedBy, state.revision)}`,
		`session_id: ${state.id} · ${state.cellCount} cells · ${versions.length} versions`,
	];
	if (state.selection && state.selection.cellIds.length > 0) {
		parts.push(
			`The user currently has these cells selected: ${state.selection.cellIds.join(", ")}`,
		);
	}
	parts.push("");
	if (view === "xml") {
		parts.push("Full document:", state.xml);
	} else {
		const cells = projectToCompact(state.xml);
		parts.push(
			`${cells.length} drawable cells (compact form; write with action="apply" using base_revision=${state.revision}):`,
			compactCellsToXml(cells) || "(no cells yet)",
		);
	}
	if (versions.length > 0) {
		parts.push(
			"",
			`Versions: ${versions
				.slice(0, 5)
				.map((v) => `${v.id}@r${v.revision} (${v.author}, +${v.added} ~${v.updated} -${v.removed})`)
				.join(", ")}`,
		);
	}
	return {
		output: parts.join("\n"),
		metadata: {
			drawioSessionId: state.id,
			revision: state.revision,
			updatedBy: state.updatedBy,
			cellCount: state.cellCount,
			selection: state.selection?.cellIds ?? null,
		},
	};
}

async function runApply(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id) return { output: 'action="apply" requires session_id.', isError: true };
	if (args.base_revision === undefined) {
		return {
			output:
				'action="apply" requires base_revision — the revision you last read with action="get". Writing without it could silently overwrite the user\'s own edits.',
			isError: true,
		};
	}
	if (!args.operations || args.operations.length === 0) {
		return { output: 'action="apply" requires at least one operation.', isError: true };
	}
	const result = await applyOperations(ctx.narratorId, args.session_id, {
		baseRevision: args.base_revision,
		operations: args.operations as DrawioOperation[],
		label: `${args.operations.length} op(s)`,
	});
	if (!result.ok) return { output: formatWriteFailure('"apply"', result), isError: true };
	return {
		output: `Applied ${args.operations.length} operation(s) — canvas is now revision ${result.revision} with ${result.cellCount} cells.\nChanged cells: ${result.changedCellIds.join(", ") || "(none)"}.\nThe user sees this immediately if the canvas panel is open. Call action="screenshot" to check the result yourself.`,
		metadata: {
			drawioSessionId: args.session_id,
			revision: result.revision,
			changedCellIds: result.changedCellIds,
		},
	};
}

async function runReplace(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id) return { output: 'action="replace" requires session_id.', isError: true };
	if (args.base_revision === undefined) {
		return {
			output: 'action="replace" requires base_revision. Call action="get" first.',
			isError: true,
		};
	}
	if (!args.xml) return { output: 'action="replace" requires xml.', isError: true };
	const result = await replaceXml(ctx.narratorId, args.session_id, {
		baseRevision: args.base_revision,
		xml: args.xml,
		label: "replace",
	});
	if (!result.ok) return { output: formatWriteFailure('"replace"', result), isError: true };
	return {
		output: `Replaced the whole document — canvas is now revision ${result.revision} with ${result.cellCount} cells.\nChanged cells: ${result.changedCellIds.join(", ") || "(none)"}.`,
		metadata: {
			drawioSessionId: args.session_id,
			revision: result.revision,
			changedCellIds: result.changedCellIds,
		},
	};
}

async function runScreenshot(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id)
		return { output: 'action="screenshot" requires session_id.', isError: true };
	const state = await getSessionState(ctx.narratorId, args.session_id);
	if (!state) return missingSession(ctx, args.session_id);
	const rendered = await renderDiagram({
		xml: state.xml,
		format: "png",
		...(args.max_width ? { maxWidth: args.max_width } : {}),
	});
	if (!rendered.ok) {
		return {
			output: `Could not render the canvas: ${rendered.error}\nThe canvas itself is intact at revision ${state.revision}; this is a rendering-side problem, not a data loss.`,
			isError: true,
			metadata: {
				drawioSessionId: state.id,
				revision: state.revision,
				renderFailure: rendered.reason,
			},
		};
	}
	const base64 = Buffer.from(rendered.data).toString("base64");
	let savedFilePath: string | undefined;
	if (args.file_path) {
		savedFilePath = resolve(ctx.cwd, args.file_path);
		await writeRenderedFile(ctx, savedFilePath, rendered.data);
	}
	const share = await saveSharePreview(rendered.data, "canvas.png", "drawio");
	const metadata: Record<string, unknown> = {
		drawioSessionId: state.id,
		revision: state.revision,
		width: rendered.width,
		height: rendered.height,
		...(savedFilePath ? { savedFilePath } : {}),
		...(share ? { screenshotPreview: true, previewUrl: share.previewUrl } : {}),
	};
	const size = rendered.width && rendered.height ? ` (${rendered.width}x${rendered.height})` : "";
	return {
		output:
			`Canvas "${state.title}" rendered to PNG${size}, ${rendered.data.length} bytes at revision ${state.revision}.` +
			(savedFilePath ? `\nSaved to: ${savedFilePath}` : "") +
			`\nCheck it for overlapping boxes, text spilling outside its shape, and edges crossing through shapes; fix with action="apply" if needed.`,
		images: [{ format: "png", base64 }],
		metadata,
	};
}

async function runExport(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id) return { output: 'action="export" requires session_id.', isError: true };
	if (!args.path) return { output: 'action="export" requires path.', isError: true };
	if (!args.format)
		return { output: 'action="export" requires format (drawio|png|svg).', isError: true };
	const state = await getSessionState(ctx.narratorId, args.session_id);
	if (!state) return missingSession(ctx, args.session_id);
	const absolutePath = resolve(ctx.cwd, args.path);

	if (args.format === "drawio") {
		await mkdir(dirname(absolutePath), { recursive: true });
		await writeFile(absolutePath, state.xml, "utf8");
		await trackFileChange(ctx, absolutePath, "write");
		return {
			output: `Exported the canvas as draw.io XML to ${absolutePath} (revision ${state.revision}, ${Buffer.byteLength(state.xml, "utf8")} bytes).\nRe-import it later with action="import".`,
			metadata: { drawioSessionId: state.id, revision: state.revision, exportedPath: absolutePath },
		};
	}

	const rendered = await renderDiagram({ xml: state.xml, format: args.format });
	if (!rendered.ok) {
		return {
			output: `Could not export as ${args.format}: ${rendered.error}\nThe canvas is intact at revision ${state.revision}.`,
			isError: true,
			metadata: {
				drawioSessionId: state.id,
				revision: state.revision,
				renderFailure: rendered.reason,
			},
		};
	}
	await writeRenderedFile(ctx, absolutePath, rendered.data);
	const size = rendered.width && rendered.height ? ` (${rendered.width}x${rendered.height})` : "";
	return {
		output: `Exported the canvas as ${args.format.toUpperCase()}${size} to ${absolutePath} (${rendered.data.length} bytes, revision ${state.revision}).`,
		metadata: {
			drawioSessionId: state.id,
			revision: state.revision,
			exportedPath: absolutePath,
			width: rendered.width,
			height: rendered.height,
		},
	};
}

async function runVersions(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id) return { output: 'action="versions" requires session_id.', isError: true };
	const state = await getSessionState(ctx.narratorId, args.session_id);
	if (!state) return missingSession(ctx, args.session_id);
	const versions = (await listVersions(ctx.narratorId, args.session_id)) ?? [];
	if (versions.length === 0) {
		return {
			output: `Canvas "${state.title}" has no recorded versions yet.`,
			metadata: { drawioSessionId: state.id },
		};
	}
	const lines = versions.map(
		(v) =>
			`- ${v.id} · revision ${v.revision} · ${new Date(v.at).toISOString()} · ${v.author}${v.label ? ` (${v.label})` : ""} · +${v.added} ~${v.updated} -${v.removed}`,
	);
	return {
		output: `Canvas "${state.title}" (current revision ${state.revision}) has ${versions.length} versions:\n${lines.join("\n")}\nRestore one with action="restore" and version_id. Restoring appends a new revision; history is never rewritten.`,
		metadata: {
			drawioSessionId: state.id,
			revision: state.revision,
			versionCount: versions.length,
		},
	};
}

async function runRestore(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id) return { output: 'action="restore" requires session_id.', isError: true };
	if (!args.version_id) return { output: 'action="restore" requires version_id.', isError: true };
	const result = await restoreVersion(ctx.narratorId, args.session_id, args.version_id);
	if (!result.ok) {
		if (result.reason === "invalid") {
			return {
				output: `Could not restore ${args.version_id}: ${result.error ?? "unknown version"}. Call action="versions" to list them.`,
				isError: true,
			};
		}
		return { output: formatWriteFailure('"restore"', result), isError: true };
	}
	return {
		output: `Restored ${args.version_id} as a NEW revision ${result.revision} (${result.cellCount} cells); the previous content is still in history.\nChanged cells: ${result.changedCellIds.slice(0, 20).join(", ") || "(none)"}.`,
		metadata: {
			drawioSessionId: args.session_id,
			revision: result.revision,
			restoredFrom: args.version_id,
		},
	};
}

async function runList(ctx: ToolContext): Promise<ToolResult> {
	const sessions = await listSessions(ctx.narratorId);
	return {
		output: `${describeSessions(sessions)}${sessions.length > 0 ? '\n\nRead one with action="get" (session_id).' : '\nStart one with action="create".'}`,
		metadata: { sessionCount: sessions.length, sessionIds: sessions.map((s) => s.id) },
	};
}

async function runClose(args: DrawioArgs, ctx: ToolContext): Promise<ToolResult> {
	if (!args.session_id) return { output: 'action="close" requires session_id.', isError: true };
	const closed = await closeSession(ctx.narratorId, args.session_id);
	if (!closed) return missingSession(ctx, args.session_id);
	return {
		output: `Closed canvas ${args.session_id}. Its stored file is gone, so this cannot be undone — export first next time if the diagram is worth keeping.`,
		metadata: { drawioSessionId: args.session_id, closed: true },
	};
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const drawioTool: ToolDefinition = {
	name: "Drawio",
	description: `Draw and edit a shared draw.io canvas. The user watches every change live when the canvas panel is open, and may also edit by hand — always \`get\` before you write, and pass the exact base_revision you read, so their edits are never overwritten.

Actions: create | import | get | apply | replace | screenshot | export | versions | restore | list | close | guide

${DRAWIO_TOOL_GUIDE_SHORT}`,
	parameters,
	async execute(rawArgs, ctx): Promise<ToolResult> {
		const parsed = parameters.safeParse(rawArgs);
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			const where = issue?.path?.length ? ` at "${issue.path.join(".")}"` : "";
			return {
				output: `Invalid Drawio request${where}: ${issue?.message ?? "the arguments did not match the schema"}.`,
				isError: true,
			};
		}
		const args = parsed.data;
		switch (args.action) {
			case "create":
				return runCreate(args, ctx);
			case "import":
				return runImport(args, ctx);
			case "get":
				return runGet(args, ctx);
			case "apply":
				return runApply(args, ctx);
			case "replace":
				return runReplace(args, ctx);
			case "screenshot":
				return runScreenshot(args, ctx);
			case "export":
				return runExport(args, ctx);
			case "versions":
				return runVersions(args, ctx);
			case "restore":
				return runRestore(args, ctx);
			case "list":
				return runList(ctx);
			case "close":
				return runClose(args, ctx);
			case "guide":
				return {
					output: getDrawioGuide(),
					metadata: { guide: "full" },
				};
			default: {
				const exhaustive: never = args.action;
				return { output: `Unsupported action: ${String(exhaustive)}`, isError: true };
			}
		}
	},
};
