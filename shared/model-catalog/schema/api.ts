import type { TimeOfUsePriceGroup } from "../card";
import type { ModelOverride, OverrideField } from "../override";
import type { MatchedVia } from "./catalog";

/** GET /api/model-catalog/status (and every update action's response). */
export interface CatalogStatus {
	/** Short catalog version (commit or bundle hash prefix). */
	version: string;
	publishedAt: string;
	source: "builtin" | "downloaded";
	models: number;
	autoUpdate: boolean;
	lastCheckedAt?: string;
	lastError?: string;
	/** A downloaded catalog waiting to be applied (only when auto update is off). */
	pending?: { version: string; publishedAt: string; added: number; changed: number };
}

/** Where an effective value comes from, in the words the editor shows. */
export type FieldOrigin =
	/** The public model catalog. */
	| "catalog"
	/** Reported by the gateway or the provider's model listing. */
	| "upstream"
	/** The provider's configured default context window. */
	| "provider"
	/** The user's model-wide override. */
	| "model"
	/** The user's override for this provider entry. */
	| "connection"
	/** Nothing declared; the runtime default applies. */
	| "default";

export type EffectiveFields = {
	[K in OverrideField]?: { value: NonNullable<ModelOverride[K]>; origin: FieldOrigin };
};

/** One provider entry (`provider:model`) as the models page and provider page show it. */
export interface ModelDescription {
	model: string;
	/** Local model owning this source, or the catalog match for a not-yet-saved value. */
	catalogModelId?: string;
	catalogName?: string;
	/** Generic budget only: no source override, provider default or discovery. */
	modelContextWindow?: number;
	/** Editor only: binds edits to both the observed ownership and override generation. */
	overrideRevision?: string;
	matchedVia: MatchedVia;
	/** A saved source has an explicit owner even when the catalog did not know it. */
	modelWideEditable: boolean;
	effective: EffectiveFields;
	/** Catalog rates by time of use, separate from standard effective prices. */
	timeOfUsePrices?: TimeOfUsePriceGroup[];
	modelOverride?: ModelOverride;
	connectionOverride?: ModelOverride;
	/** Editor only: baseline before either local scope is applied, and the generic catalog entry. */
	automatic?: ModelOverride;
	modelAutomatic?: ModelOverride;
	limits?: Pick<ModelOverride, "contextWindow" | "maxOutputTokens">;
	/** Allowed protocol exceptions for this binding, never inferred from its display label. */
	protocols?: string[];
}

/** POST /api/model-catalog/models {models: string[]} */
export interface ModelDescriptionsResponse {
	revision: number;
	models: ModelDescription[];
}

/** PUT /api/model-catalog/overrides; `fields: null` clears the override. */
export interface ModelOverrideRequest {
	scope: "model" | "connection";
	/** Model id for `model`, the full `provider:model` value for `connection`. */
	key: string;
	expectedRevision?: string;
	fields: ModelOverride | null;
}

/** Field-level rejection body (HTTP 400). */
export interface ModelOverrideError {
	error: string;
	code: "INVALID_OVERRIDE";
	field: string;
}
