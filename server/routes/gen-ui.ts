import { type CanvasLocator, isCanvasId, isCanvasNarratorId, isCanvasRef } from "@shared/canvas";
import {
	type GenUiFileReference,
	type GenUiPreview,
	readGenUiFileReference,
} from "@shared/gen-ui-files";
import type { GenUiKitBundle } from "@shared/gen-ui-kit";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-tool-policy";
import { QUESTION_ANSWER_MAX_BYTES } from "@shared/question-protocol";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AppError } from "../lib/errors";
import { genUiRequestSubmissionSchema, knowledgeCanvasQuerySchema } from "../lib/validators/gen-ui";
import { answerGenUiForm, readGenUiFormFields } from "../services/gen-ui/form-wait";
import type { KitOverview } from "../services/gen-ui/kit-service";
import { registerCanvasPreview } from "../services/gen-ui/preview-updates";

export interface GenUiRouteDependencies {
	/**
	 * Write access to the narrator, returning the user id. `drive` is for an action that makes the
	 * narrator act on the person's behalf (approving a kit build wakes it, a form answer resumes
	 * its waiting call): a team coordinator then also needs project write
	 * (`teams/coordinator-drive-access.ts`).
	 */
	authorize(c: Context, narratorId: string, purpose?: "drive"): Promise<string>;
	tool(
		narratorId: string,
		toolUseId: string,
		toolCallId: string,
	): Promise<{
		id: string;
		toolName: string;
		narratorId: string;
		toolUseId: string;
		status: string;
		executionDeviceId?: string | null;
		executionCwd?: string | null;
		completedAt?: string | null;
		/** Absent in older callers/mocks: no live card, the result is the only reference. */
		inputJson?: unknown;
		outputJson: unknown;
		executionOriginToolCallId?: string | null;
	}>;
	/**
	 * The reference for an app whose tool call has not returned yet. Only `render({path})`
	 * qualifies, and the service refuses anything outside the workspace GenUI directory.
	 */
	liveReference: typeof import("../services/gen-ui/live-reference").resolveLiveGenUiReference;
	knowledgeReference: typeof import("../services/gen-ui/live-reference").resolveKnowledgeCanvas;
	preview(
		narratorId: string,
		userId: string,
		reference: GenUiFileReference,
		signal: AbortSignal,
	): Promise<GenUiPreview>;
	kit: {
		overview(narratorId: string, userId: string, signal: AbortSignal): Promise<KitOverview>;
		bundle(narratorId: string, userId: string, signal: AbortSignal): Promise<GenUiKitBundle>;
		approve(narratorId: string, userId: string, requestId: string): Promise<KitOverview>;
		dismiss(narratorId: string, requestId: string): Promise<{ dismissed: boolean }>;
	};
	answerForm: typeof answerGenUiForm;
}
const defaults: GenUiRouteDependencies = {
	async authorize(c, narratorId, purpose) {
		const { narratorPrincipalOf, requireNarratorAccess } = await import("../lib/narrator-access");
		const { canWriteNarrator } = await import("../services/narrator-acl");
		const principal = narratorPrincipalOf(c);
		const narrator = await requireNarratorAccess(c, narratorId, "read");
		if (!principal.userId || !(await canWriteNarrator(narrator, principal)))
			throw new AppError(
				"Public/read-only readers cannot access live UI workspace files",
				403,
				"UI_PRIVATE_FILES",
			);
		if (purpose === "drive") {
			const { assertCanDriveTeamCoordinator } =
				await import("../services/teams/coordinator-drive-access");
			await assertCanDriveTeamCoordinator(narratorId, principal);
		}
		return principal.userId;
	},
	async tool(narratorId, toolUseId, toolCallId) {
		const { narratorService } = await import("../services/narrator-service");
		return narratorService.getToolCallDetail(narratorId, toolUseId, { toolCallId });
	},
	async liveReference(options) {
		const { resolveLiveGenUiReference } = await import("../services/gen-ui/live-reference");
		return resolveLiveGenUiReference(options);
	},
	async knowledgeReference(options) {
		const { resolveKnowledgeCanvas } = await import("../services/gen-ui/live-reference");
		return resolveKnowledgeCanvas(options);
	},
	async preview(...args) {
		const { buildGenUiPreview } = await import("../services/gen-ui/preview");
		return buildGenUiPreview(...args);
	},
	kit: {
		async overview(...args) {
			const { kitService } = await import("../services/gen-ui/kit-service");
			return kitService.overview(...args);
		},
		async bundle(...args) {
			const { kitService } = await import("../services/gen-ui/kit-service");
			return kitService.bundle(...args);
		},
		async approve(...args) {
			const { kitService } = await import("../services/gen-ui/kit-service");
			return kitService.approve(...args);
		},
		async dismiss(...args) {
			const { kitService } = await import("../services/gen-ui/kit-service");
			return kitService.dismiss(...args);
		},
	},
	answerForm: answerGenUiForm,
};

/** The directory argument of a still-running render({path}); anything else has no live card. */
function liveAppPath(input: unknown): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const value = input as { action?: unknown; path?: unknown };
	return value.action === "render" && typeof value.path === "string" && value.path
		? value.path
		: undefined;
}

function canvasQuery(c: Context, mode: "request" | "view"): CanvasLocator {
	const query = c.req.queries();
	const narratorId = c.req.param("id");
	const canvasId = query.canvasId?.[0];
	const allowed = ["canvasId", "toolUseId", "toolCallId"];
	if (mode === "view") allowed.push("conversationId", "targetNarratorId");
	if (
		isCanvasNarratorId(narratorId) &&
		Object.keys(query).every((key) => allowed.includes(key) && query[key]?.length === 1)
	) {
		if (!query.toolUseId && !query.toolCallId && isCanvasId(canvasId)) return { canvasId };
		const ref = {
			narratorId,
			toolUseId: query.toolUseId?.[0],
			toolCallId: query.toolCallId?.[0],
			...(canvasId !== undefined ? { canvasId } : {}),
		};
		if (isCanvasRef(ref)) return ref;
	}
	throw new AppError(
		"Identify the canvas with canvasId or the original toolUseId and toolCallId",
		400,
		"UI_REFERENCE_REQUIRED",
	);
}

function sendPreview(c: Context, preview: GenUiPreview) {
	if (preview.sourceHash && !preview.publicationPending) {
		const etag = `"${preview.sourceHash}"`;
		c.header("ETag", etag);
		// A matching browser copy does not prove the artifact snapshot was published.
		if (c.req.header("If-None-Match") === etag) {
			if (preview.canvasId) c.header("X-Canvas-Id", preview.canvasId);
			return c.body(null, 304);
		}
	}
	return c.json(preview);
}

const requestPath = "/:id/gen-ui/requests/:requestId";
export function createGenUiRoutes(overrides: Partial<GenUiRouteDependencies> = {}) {
	const deps = { ...defaults, ...overrides };
	const app = new Hono();
	app.onError((error, c) => {
		if (error instanceof AppError)
			return c.json(
				{
					error: error.message,
					code: error.code,
					// Lets the client show a catalogued refusal in the reader's language.
					...(error.messageCode ? { messageCode: error.messageCode } : {}),
				},
				error.statusCode as 400,
			);
		return c.json(
			{ error: "UI preview could not be built safely", code: "UI_PREVIEW_FAILED" },
			422,
		);
	});
	app.get("/:id/gen-ui/preview/:toolUseId", async (c) => {
		c.header("Cache-Control", "no-store");
		c.header("X-Content-Type-Options", "nosniff");
		const narratorId = c.req.param("id");
		const toolUseId = c.req.param("toolUseId");
		const toolCallId = c.req.query("toolCallId");
		if (
			!toolCallId ||
			[narratorId, toolUseId, toolCallId].some((id) => id.length > 200) ||
			Object.keys(c.req.query()).some((key) => key !== "toolCallId")
		)
			throw new AppError(
				"Only toolCallId may select a UI preview; source paths are not accepted",
				400,
				"UI_REFERENCE_REQUIRED",
			);
		const userId = await deps.authorize(c, narratorId);
		const tool = await deps.tool(narratorId, toolUseId, toolCallId);
		const unavailable = () =>
			new AppError(
				"The selected tool result is not a Canvas file reference",
				404,
				"UI_REFERENCE_NOT_FOUND",
			);
		if (
			tool.toolName !== GEN_UI_TOOL_NAME ||
			tool.id !== toolCallId ||
			tool.toolUseId !== toolUseId
		)
			throw unavailable();
		const output = tool.outputJson;
		const metadata =
			output && typeof output === "object" && "_metadata" in output ? output._metadata : null;
		let reference = readGenUiFileReference(
			metadata && typeof metadata === "object" && "genUi" in metadata ? metadata.genUi : null,
		);
		if (!reference) {
			// Only a live, local-to-this-session execution can borrow its own input before
			// a result exists. Never resolve a historical relative path in today's workspace.
			const appPath = liveAppPath(tool.inputJson);
			const { executionDeviceId, executionCwd } = tool;
			if (
				tool.status !== "running" ||
				tool.completedAt ||
				tool.narratorId !== narratorId ||
				tool.executionOriginToolCallId ||
				!appPath ||
				!executionDeviceId ||
				!executionCwd
			)
				throw unavailable();
			reference = await deps.liveReference({
				narratorId,
				toolUseId,
				toolCallId,
				appPath,
				executionDeviceId,
				executionCwd,
			});
		}
		if (
			reference.toolUseId !== toolUseId ||
			(reference.toolCallId !== toolCallId &&
				reference.toolCallId !== tool.executionOriginToolCallId)
		)
			throw unavailable();
		// COW preserves output bytes and records the original PK in a trusted column.
		// Never fall back to an invisible origin row or accept provenance from client input.
		const signal = c.req.raw.signal;
		const visible = { ...reference, toolCallId: tool.id };
		// Only successful, private, original show receipts can publish. Order the build
		// itself with show and other readers; an already compiled bundle may be stale.
		const receipt = metadata as {
			genUiShow?: { version?: unknown; previewOnly?: boolean };
			genUiForm?: unknown;
		} | null;
		let preview: GenUiPreview;
		if (
			deps.preview === defaults.preview &&
			tool.status === "success" &&
			tool.narratorId === narratorId &&
			!tool.executionOriginToolCallId &&
			receipt?.genUiShow?.version === 1 &&
			receipt.genUiShow.previewOnly !== true &&
			receipt.genUiForm === undefined
		) {
			const { refreshCanvasArtifact } = await import("../services/artifacts");
			preview = await refreshCanvasArtifact({ narratorId, userId, reference, signal });
		} else {
			preview = await deps.preview(narratorId, userId, visible, signal);
		}
		// Re-check narrator access as well as filesystem policy before releasing source.
		if ((await deps.authorize(c, narratorId)) !== userId)
			throw new AppError("Preview principal changed", 403, "UI_PRIVATE_FILES");
		registerCanvasPreview(narratorId, visible);
		return sendPreview(c, preview);
	});
	// A canvas kept in the repository's knowledge/ has no tool call behind it. The file itself
	// is the authority: same access as reading it, display only, never published.
	app.get("/:id/gen-ui/knowledge", async (c) => {
		c.header("Cache-Control", "no-store");
		c.header("X-Content-Type-Options", "nosniff");
		const narratorId = c.req.param("id");
		const query = knowledgeCanvasQuerySchema.safeParse(c.req.query());
		if (!query.success)
			throw new AppError("deviceId and path are required", 400, "UI_REFERENCE_REQUIRED");
		const userId = await deps.authorize(c, narratorId);
		const reference = await deps.knowledgeReference({ narratorId, ...query.data });
		const preview = await deps.preview(narratorId, userId, reference, c.req.raw.signal);
		if ((await deps.authorize(c, narratorId)) !== userId)
			throw new AppError("Preview principal changed", 403, "UI_PRIVATE_FILES");
		return sendPreview(c, preview);
	});
	// Component kit: state for the chat UI, the built bundle, and the user's confirmation
	// of a build. Same audience as previews: the files are the workspace's own.
	app.get("/:id/gen-ui/kit", async (c) => {
		c.header("Cache-Control", "no-store");
		const narratorId = c.req.param("id");
		const userId = await deps.authorize(c, narratorId);
		return c.json(await deps.kit.overview(narratorId, userId, c.req.raw.signal));
	});
	app.get("/:id/gen-ui/kit/bundle", async (c) => {
		c.header("Cache-Control", "no-store");
		c.header("X-Content-Type-Options", "nosniff");
		const narratorId = c.req.param("id");
		const userId = await deps.authorize(c, narratorId);
		const bundle = await deps.kit.bundle(narratorId, userId, c.req.raw.signal);
		if ((await deps.authorize(c, narratorId)) !== userId)
			throw new AppError("Kit principal changed", 403, "UI_PRIVATE_FILES");
		return c.json(bundle);
	});
	const requestId = async (c: Context): Promise<string> => {
		const body: unknown = await c.req.json().catch(() => null);
		const id =
			body && typeof body === "object" ? (body as { requestId?: unknown }).requestId : null;
		if (typeof id !== "string" || id.length === 0 || id.length > 64)
			throw new AppError("requestId is required", 400, "UI_KIT_REQUEST_REQUIRED");
		return id;
	};
	app.post("/:id/gen-ui/kit/approve", async (c) => {
		const narratorId = c.req.param("id");
		// Approving wakes the narrator to build the kit: driving it.
		const userId = await deps.authorize(c, narratorId, "drive");
		return c.json(await deps.kit.approve(narratorId, userId, await requestId(c)));
	});
	app.post("/:id/gen-ui/kit/dismiss", async (c) => {
		const narratorId = c.req.param("id");
		await deps.authorize(c, narratorId);
		return c.json(await deps.kit.dismiss(narratorId, await requestId(c)));
	});
	app.get("/:id/gen-ui/canvas-view", async (c) => {
		c.header("Cache-Control", "no-store");
		const canvas = canvasQuery(c, "view");
		const conversationId = c.req.query("conversationId");
		const target = c.req.query("targetNarratorId");
		if (
			!isCanvasNarratorId(conversationId) ||
			(target !== undefined && !isCanvasNarratorId(target))
		)
			throw new AppError(
				"Invalid canvas conversation or message target",
				400,
				"UI_REFERENCE_REQUIRED",
			);
		const source = c.req.param("id");
		const userId = await deps.authorize(c, source, "drive");
		const { assertCanvasAccess } = await import("../services/gen-ui/input-request");
		let canvasId: string | undefined;
		for (const narratorId of new Set([source, conversationId, target ?? conversationId]))
			canvasId = await assertCanvasAccess({ narratorId, userId, canvas, signal: c.req.raw.signal });
		return c.json({ ok: true, canvasId });
	});
	app.get("/:id/gen-ui/canvas-request", async (c) => {
		c.header("Cache-Control", "no-store");
		const canvas = canvasQuery(c, "request");
		const narratorId = c.req.param("id");
		const userId = await deps.authorize(c, narratorId, "drive");
		const { getCanvasRequest } = await import("../services/gen-ui/input-request");
		const request = await getCanvasRequest({
			canvas,
			narratorId,
			userId,
			signal: c.req.raw.signal,
		});
		return c.json({ request });
	});
	app.get(requestPath, async (c) => {
		c.header("Cache-Control", "no-store");
		const { id: narratorId, requestId } = c.req.param();
		const { assertInputRequestBackend, getGenUiRequest } =
			await import("../services/gen-ui/input-request");
		assertInputRequestBackend();
		const userId = await deps.authorize(c, narratorId, "drive");
		return c.json(
			await getGenUiRequest({ narratorId, userId, requestId, signal: c.req.raw.signal }),
		);
	});
	app.post(
		requestPath,
		bodyLimit({
			maxSize: QUESTION_ANSWER_MAX_BYTES + 1024,
			onError: (c) =>
				c.json({ error: "Input request answer is too large", code: "UI_REQUEST_TOO_LARGE" }, 413),
		}),
		async (c) => {
			c.header("Cache-Control", "no-store");
			const { id: narratorId, requestId } = c.req.param();
			const { assertInputRequestBackend, submitGenUiRequest } =
				await import("../services/gen-ui/input-request");
			assertInputRequestBackend();
			const userId = await deps.authorize(c, narratorId, "drive");
			const parsed = genUiRequestSubmissionSchema.safeParse(await c.req.json().catch(() => null));
			if (!parsed.success)
				throw new AppError("Invalid input request answer", 400, "UI_REQUEST_INVALID");
			const { getUserLanguage } = await import("../lib/prompt-i18n");
			const locale = await getUserLanguage(userId);
			return c.json(
				await submitGenUiRequest({
					narratorId,
					userId,
					requestId,
					submission: parsed.data,
					locale,
					signal: c.req.raw.signal,
				}),
			);
		},
	);
	// The reader's answer to a form a `render` with `wait: true` is holding its call open
	// for. Answering is acting in the conversation, so it takes the same write access, and the
	// answer resumes the call: driving the narrator, as answering a question is.
	app.post("/:id/gen-ui/form/:toolUseId", async (c) => {
		const narratorId = c.req.param("id");
		const toolUseId = c.req.param("toolUseId");
		if (toolUseId.length > 200) throw new AppError("Invalid tool call", 400, "UI_FORM_INVALID");
		await deps.authorize(c, narratorId, "drive");
		// Old clients interpret a 409 as permission to post the answer to chat.
		// Missing identity is a client-version error, never a stale decision.
		const ids = c.req.queries("toolCallId");
		const toolCallId = ids?.[0];
		if (ids?.length !== 1 || !toolCallId?.trim() || toolCallId.length > 200)
			throw new AppError("Refresh the page before answering this form", 400, "UI_FORM_INVALID");
		const body: unknown = await c.req.json().catch(() => null);
		const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
		let answer: Parameters<GenUiRouteDependencies["answerForm"]>[2];
		if (input.status === "closed") answer = { status: "closed" };
		else {
			const fields = readGenUiFormFields(input.fields ?? {});
			if (input.status !== "submitted" || !fields || typeof input.message !== "string")
				throw new AppError("Not a form answer", 400, "UI_FORM_INVALID");
			answer = { status: "submitted", message: input.message, fields };
		}
		if (!deps.answerForm(narratorId, toolUseId, answer, toolCallId))
			throw new AppError("Nothing is waiting for this form", 409, "UI_FORM_NOT_WAITING");
		return c.json({ ok: true });
	});
	return app;
}
export const genUiRoutes = createGenUiRoutes();
