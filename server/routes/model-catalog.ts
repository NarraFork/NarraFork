import { OverrideValidationError } from "@shared/model-catalog/override";
import type { ModelOverrideRequest } from "@shared/model-catalog/schema/api";
import { parseModelId } from "@shared/model-id";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import type { AutoSourcePreview } from "@shared/model-routing";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { buildAppErrorResponse } from "../lib/app-error-response";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";
import {
	applyModelCatalogUpdate,
	canonicalCatalogModelId,
	catalogModelFamily,
	catalogModelName,
	checkModelCatalogUpdate,
	getEffectiveModelCard,
	getModelCatalogStatus,
	getModelEditorRevision,
	getModelOverridesRevision,
	restoreBuiltinModelCatalog,
	setModelCatalogAutoUpdate,
	setModelOverride,
} from "../lib/model-catalog";
import { describeModel, describeModels, MAX_DESCRIBED_MODELS } from "../lib/model-catalog/describe";
import { sanitizeCatalogErrorText } from "../lib/model-catalog/error-text";
import { libraryIdentity, libraryModel } from "../lib/model-catalog/model-library";
import { modelOptionsClient } from "../lib/model-options";
import { ModelOptionsError, parseModelOptionsQuery } from "../lib/model-options-contract";
import { buildRuntimeModelSummary } from "../lib/model-runtime";
import { listAutoModels } from "../lib/model-sourcing/auto-models";
import { requireNarratorAccess } from "../lib/narrator-access";
import { FOLLOW_DEFAULT_MODEL, notifyModelLibraryChange } from "../lib/settings";
import {
	changeModelRoutingGrant,
	hasModelRoutingGrant,
} from "../lib/settings/model-routing-grants";
import { getSourceGroupByPrefix } from "../lib/sourcing/source-groups";
import { requireAdmin } from "../middleware/auth";
import { lastServedForSummary, lastServedProvider } from "../services/auto-sticky-source";
import { changeModelLibrary, discoverModels, getModelLibrary } from "../services/model-library";
import {
	getRoutingView,
	previewRouting,
	saveRouting,
	undoRouting,
} from "../services/model-routing";
import { getNarratorRuntimeModel } from "../services/narrator-session-state";
import { resolveSubagentModelInheritance } from "../services/subagent-model";

const smallBody = bodyLimit({
	maxSize: 256 * 1024,
	onError: (c) => c.json({ error: "Request body is too large" }, 413),
});

export const modelCatalogRoutes = new Hono();
modelCatalogRoutes.onError((error, c) => {
	const appErrorResponse = buildAppErrorResponse(error, c);
	if (appErrorResponse) return appErrorResponse;
	if (error instanceof OverrideValidationError)
		return c.json({ error: error.message, code: "INVALID_OVERRIDE", field: error.field }, 400);
	logger.error("model-catalog request failed", {
		message: error instanceof Error ? error.message : String(error),
	});
	// Unexpected errors may embed host paths; the wire body must not.
	return c.json(
		{
			error: sanitizeCatalogErrorText(error) || "Model catalog request failed",
			code: "CATALOG_ERROR",
		},
		400,
	);
});

modelCatalogRoutes.get("/status", (c) => c.json(getModelCatalogStatus()));

// Session authentication is enforced by app.ts before this router. Each request validates
// its own bounds and revision; this path never calls legacy full-list/card builders.
modelCatalogRoutes.get("/options", async (c) => {
	try {
		const query = parseModelOptionsQuery(c.req.query());
		return c.json(await modelOptionsClient.query(query, c.req.raw.signal));
	} catch (error) {
		if (error instanceof ModelOptionsError)
			return c.json(
				{ error: error.message, code: error.code, retryable: error.status !== 400 },
				error.status,
			);
		if (c.req.raw.signal.aborted) throw error;
		return c.json(
			{
				error: "Model options worker is unavailable",
				code: "MODEL_OPTIONS_UNAVAILABLE",
				retryable: true,
			},
			503,
		);
	}
});

/** Cold triggers query just one model, without loading the full directory or treating
 * a projected source as an observation. The ordinary options route cannot supply affinity. */
modelCatalogRoutes.get("/source-preview", async (c) => {
	const id = c.req.query("modelId")?.trim();
	const narratorId = c.req.query("narratorId");
	if (
		!id ||
		id.length > 256 ||
		id.includes(":") ||
		(narratorId !== undefined && (!narratorId || narratorId.length > 128))
	)
		return c.json({ error: "Invalid model or narrator id" }, 400);
	if (narratorId) await requireNarratorAccess(c, narratorId, "read");
	const stickyProvider = narratorId ? await lastServedProvider(narratorId) : undefined;
	const sourceModelId = canonicalCatalogModelId(id) ?? id;
	try {
		const page = await modelOptionsClient.query(
			{ q: "", scope: "concrete", sourceModelId, limit: 1, preview: { stickyProvider } },
			c.req.raw.signal,
		);
		if (narratorId) await requireNarratorAccess(c, narratorId, "read");
		const d = page.decision;
		if (!d) return c.json({ error: "Source preview missing" }, 503);
		const value = d.reason === "unavailable" ? null : d.value;
		const provider = value ? (parseModelId(value).provider ?? null) : null;
		const name = provider ? getSourceGroupByPrefix(provider)?.name : undefined;
		const response: AutoSourcePreview = {
			value,
			provider,
			reason: d.reason,
			...(name && name.length <= 128 && { name }),
		};
		return c.json(response);
	} catch (error) {
		if (error instanceof ModelOptionsError)
			return c.json({ error: error.message, code: error.code }, error.status);
		throw error;
	}
});
modelCatalogRoutes.get("/runtime", async (c) => {
	const narratorId = c.req.query("narratorId");
	const requested = c.req.query("model")?.trim();
	if (requested && requested.length > 1024) return c.json({ error: "Model is too long" }, 400);
	if (narratorId && narratorId.length > 128) return c.json({ error: "Invalid narrator id" }, 400);
	const narrator = narratorId ? await requireNarratorAccess(c, narratorId, "read") : null;
	const selection = requested || narrator?.model?.trim() || FOLLOW_DEFAULT_MODEL;
	const inheritance =
		narrator && selection === FOLLOW_PARENT_MODEL
			? await resolveSubagentModelInheritance(narrator, c.get("user").sub, 0, {
					signal: c.req.raw.signal,
					deadlineAt: Date.now() + 2_000,
				}).then((value) => value.inheritance)
			: undefined;
	const observation =
		narratorId && narrator
			? getNarratorRuntimeModel(narratorId, narrator.model?.trim() || FOLLOW_DEFAULT_MODEL)
			: null;
	const summary = buildRuntimeModelSummary({
		selection,
		inheritance,
		observation,
		...(narratorId &&
			!observation && {
				lastServed: await lastServedForSummary(narratorId, inheritance?.model ?? selection),
			}),
	});
	if (narratorId) await requireNarratorAccess(c, narratorId, "read");
	return c.json(summary);
});

/**
 * Every `auto:<model>` some provider serves, with its sources in routing order: the model
 * picker's first level and its source submenu; private provider settings are never returned.
 */
modelCatalogRoutes.get("/auto", async (c) => {
	const libraryIssue = await discoverModels();
	return c.json({
		...listAutoModels(catalogModelName, catalogModelFamily),
		// Without a readable library the client lists the providers' models directly.
		...(libraryIssue !== "unreadable" && {
			library: getModelLibrary(c.get("user")?.role === "admin"),
		}),
		...(libraryIssue && { libraryIssue }),
	});
});
modelCatalogRoutes.put("/library", requireAdmin, smallBody, async (c) =>
	c.json(await changeModelLibrary(await c.req.json(), c.get("user").sub, c.req.raw.signal)),
);

// The grant subject is always the requesting session owner, never part of the request body.
modelCatalogRoutes.get("/routing/grant", requireAdmin, (c) =>
	c.json({ enabled: hasModelRoutingGrant(c.get("user").sub) }),
);
modelCatalogRoutes.put("/routing/grant", requireAdmin, smallBody, async (c) =>
	c.json(await changeModelRoutingGrant(c.get("user").sub, await c.req.json(), c.req.raw.signal)),
);
// Policy only. Ordinary model browsing does not require access to the settings document or undo history.
modelCatalogRoutes.get("/routing", requireAdmin, (c) => c.json(getRoutingView(c.req.query())));
modelCatalogRoutes.post("/routing/preview", requireAdmin, smallBody, async (c) =>
	c.json(previewRouting(await c.req.json())),
);
modelCatalogRoutes.put("/routing", requireAdmin, smallBody, async (c) =>
	c.json(await saveRouting(await c.req.json())),
);
modelCatalogRoutes.post("/routing/undo", requireAdmin, smallBody, async (c) =>
	c.json(await undoRouting(await c.req.json())),
);

/** The resolved card a running narrator uses; read by the model menu and status bar. */
modelCatalogRoutes.get("/card", (c) => {
	const model = c.req.query("model")?.trim();
	if (!model) throw new Error("model is required");
	return c.json(getEffectiveModelCard(model));
});

/** Effective fields, their origins and overrides for provider entries. */
modelCatalogRoutes.post("/models", smallBody, async (c) => {
	const body = await c.req.json<{ models?: unknown; editor?: boolean }>();
	if (
		!Array.isArray(body.models) ||
		body.models.length > MAX_DESCRIBED_MODELS ||
		body.models.some((model) => typeof model !== "string")
	)
		throw new Error(`models must be an array of at most ${MAX_DESCRIBED_MODELS} model values`);
	if (body.editor === true) {
		const [model] = body.models;
		if (body.models.length !== 1 || !model?.trim() || model.length > 1024)
			throw new Error("Expected one model value for editing");
		return c.json({ revision: getModelOverridesRevision(), models: [describeModel(model, true)] });
	}
	return c.json(await describeModels(body.models as string[]));
});

modelCatalogRoutes.put("/overrides", requireAdmin, smallBody, async (c) => {
	const body = await c.req.json<Partial<ModelOverrideRequest> & { model?: string }>();
	if (body.scope !== "model" && body.scope !== "connection")
		throw new OverrideValidationError("scope", "scope must be model or connection");
	if (typeof body.key !== "string") throw new OverrideValidationError("key", "key is required");
	const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
	const target = model ? libraryIdentity(model) : undefined;
	const existing =
		body.scope === "connection" ? libraryIdentity(body.key.trim()) : libraryModel(body.key.trim());
	if (body.expectedRevision !== undefined || target || existing) {
		const matches =
			model &&
			(body.scope === "connection"
				? model === body.key
				: (target?.modelId ?? (!existing && describeModel(model).catalogModelId)) === body.key);
		if (body.expectedRevision !== getModelEditorRevision() || !matches)
			throw new AppError(
				"Model parameters or source ownership changed. Reopen the editor before saving.",
				409,
				"MODEL_OVERRIDE_CONFLICT",
			);
	}
	setModelOverride(body.scope, body.key, body.fields ?? null);
	notifyModelLibraryChange();
	return c.json(model ? describeModel(model, body.expectedRevision !== undefined) : { ok: true });
});

modelCatalogRoutes.post("/updates/check", requireAdmin, async (c) =>
	c.json(await checkModelCatalogUpdate()),
);
modelCatalogRoutes.post("/updates/apply", requireAdmin, (c) => c.json(applyModelCatalogUpdate()));
modelCatalogRoutes.post("/updates/restore-builtin", requireAdmin, (c) =>
	c.json(restoreBuiltinModelCatalog()),
);
modelCatalogRoutes.patch("/updates/settings", requireAdmin, smallBody, async (c) => {
	const body = await c.req.json<{ autoUpdate?: unknown }>();
	if (typeof body.autoUpdate !== "boolean") throw new Error("autoUpdate must be true or false");
	return c.json(setModelCatalogAutoUpdate(body.autoUpdate));
});
