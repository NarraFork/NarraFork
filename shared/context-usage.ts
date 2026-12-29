import {
	CONTEXT_CATEGORIES,
	type ContextCharCache,
	type ContextSegment,
	type ContextToolCharacters,
	isToolCategory,
} from "./context-composition";

/** Complete logical model input, excluding binary/opaque and transport-only fields. */
export interface ContextInputCharacters {
	totalChars: number;
	systemChars: number;
	toolsChars: number;
	/** Native media may contribute prompt tokens but never contributes to totalChars. */
	hasMedia?: boolean;
	/** Transient final-request classification; snapshots retain only its paginated pin. */
	compositionSegments?: ContextSegment[] | null;
}

export const MAX_INPUT_COMPOSITION_SEGMENTS = 2048;

/** Only wire identifiers are displayable. No free-form labels, arguments, or call IDs. */
export function isContextToolName(value: unknown): value is string {
	return typeof value === "string" && value.length <= 64 && /^[\w.:-]+$/.test(value);
}

/** One budget across all segments. Leave room for 2048 segments and a 16 KiB snapshot
 * in the viewer's 256 KiB response. 48 covers JSON overhead including a safe integer. */
export function createContextToolBudget() {
	let remaining = 112 * 1024;
	return (name: string) => {
		remaining -= 48 + name.length;
		return remaining >= 0;
	};
}

/** Invalid or missing detail must not invalidate an otherwise useful category total. */
export function readSegmentTools(
	segment: Record<string, unknown>,
	reserve: ReturnType<typeof createContextToolBudget>,
): ContextToolCharacters[] | undefined {
	const { category, tools, chars } = segment;
	if (!isToolCategory(category) || !Array.isArray(tools) || !tools.length || !characterCount(chars))
		return;
	const rows: ContextToolCharacters[] = [];
	let remaining = chars;
	for (const item of tools) {
		const row = record(item);
		if (
			!row ||
			!isContextToolName(row.name) ||
			!characterCount(row.chars) ||
			row.chars === 0 ||
			row.chars > remaining ||
			!reserve(row.name)
		)
			return;
		remaining -= row.chars;
		rows.push({ name: row.name, chars: row.chars });
	}
	return rows;
}

/** Allowlist bounded metadata and require exact denominator conservation. */
export function readInputCompositionSegments(
	value: unknown,
	totalChars: number,
): ContextSegment[] | null {
	if (!Array.isArray(value) || value.length > MAX_INPUT_COMPOSITION_SEGMENTS) return null;
	const segments: ContextSegment[] = [];
	const reserve = createContextToolBudget();
	let sum = 0;
	for (const item of value) {
		const segment = record(item);
		if (
			!segment ||
			typeof segment.category !== "string" ||
			!CONTEXT_CATEGORIES.includes(segment.category as ContextSegment["category"]) ||
			!characterCount(segment.chars)
		)
			return null;
		sum += segment.chars;
		if (!Number.isSafeInteger(sum) || sum > totalChars) return null;
		if (segment.chars > 0) {
			const tools = readSegmentTools(segment, reserve);
			segments.push({
				category: segment.category as ContextSegment["category"],
				chars: segment.chars,
				...(tools && { tools }),
			});
		}
	}
	return sum === totalChars ? segments : null;
}

export type ContextUsageSource = "upstream" | "usage" | "estimate";

/** Occupancy is not billing usage. All members belong to the same logical request. */
export interface ContextUsageSnapshot {
	requestId: string;
	startedAt: string;
	source: ContextUsageSource;
	percentage: number | null;
	contextWindow: number | null;
	/** The upstream named this window itself; local window settings do not apply to it. */
	contextWindowReported?: true;
	occupiedTokens: number | null;
	inputCharacters: ContextInputCharacters | null;
	/** Frozen numeric classification, never a message body. */
	composition: ContextCharCache | null;
}

export const CONTEXT_USAGE_SNAPSHOT_MAX_BYTES = 16 * 1024;

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function boundedString(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function nullableNumber(value: unknown, positive = false): number | null | undefined {
	if (value == null) return null;
	return typeof value === "number" && Number.isFinite(value) && (positive ? value > 0 : value >= 0)
		? value
		: undefined;
}

function characterCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Allowlist only the fields retained in a snapshot, never transient segments or bodies. */
export function readInputCharacters(value: unknown): ContextInputCharacters | null {
	const input = record(value);
	if (
		!input ||
		!characterCount(input.totalChars) ||
		!characterCount(input.systemChars) ||
		!characterCount(input.toolsChars)
	)
		return null;
	if (input.systemChars + input.toolsChars > input.totalChars) return null;
	const hasMedia = input.hasMedia;
	return {
		totalChars: input.totalChars,
		systemChars: input.systemChars,
		toolsChars: input.toolsChars,
		...(typeof hasMedia === "boolean" && { hasMedia }),
	};
}

function readFixedSegments(value: unknown): ContextSegment[] | null {
	if (!Array.isArray(value) || value.length > 3) return null;
	const segments: ContextSegment[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const segment = record(item);
		if (
			!segment ||
			(segment.category !== "system" &&
				segment.category !== "summary" &&
				segment.category !== "toolDefinition") ||
			seen.has(segment.category) ||
			!characterCount(segment.chars)
		)
			return null;
		seen.add(segment.category);
		segments.push({ category: segment.category, chars: segment.chars });
	}
	return segments;
}

function readComposition(value: unknown): ContextCharCache | null {
	const input = record(value);
	if (
		!input ||
		!boundedString(input.generation, 128) ||
		!boundedString(input.revision, 512) ||
		!characterCount(input.pageCount) ||
		!characterCount(input.totalChars) ||
		!Array.isArray(input.totals) ||
		input.totals.length > CONTEXT_CATEGORIES.length
	)
		return null;
	const totals: ContextSegment[] = [];
	const seen = new Set<string>();
	let totalChars = 0;
	for (const item of input.totals) {
		const segment = record(item);
		if (
			!segment ||
			typeof segment.category !== "string" ||
			!CONTEXT_CATEGORIES.includes(segment.category as ContextSegment["category"]) ||
			seen.has(segment.category) ||
			!characterCount(segment.chars)
		)
			return null;
		seen.add(segment.category);
		totalChars += segment.chars;
		totals.push({ category: segment.category as ContextSegment["category"], chars: segment.chars });
	}
	if (!Number.isSafeInteger(totalChars) || totalChars !== input.totalChars) return null;
	let fixedPrefix: ContextCharCache["fixedPrefix"];
	if (input.fixedPrefix != null) {
		const prefix = record(input.fixedPrefix);
		const previous = readFixedSegments(prefix?.previous);
		const current = readFixedSegments(prefix?.current);
		if (
			!previous ||
			!current ||
			current.reduce((sum, segment) => sum + segment.chars, 0) > totalChars
		)
			return null;
		fixedPrefix = { previous, current };
	}
	return {
		generation: input.generation,
		revision: input.revision,
		pageCount: input.pageCount,
		totalChars,
		totals,
		...(fixedPrefix ? { fixedPrefix } : {}),
	};
}

/** Bounded, allowlisted metadata only; unknown body fields are never propagated. */
export function parseContextUsageSnapshot(value: unknown): ContextUsageSnapshot | null {
	if (typeof value === "string") {
		if (
			value.length > CONTEXT_USAGE_SNAPSHOT_MAX_BYTES ||
			new TextEncoder().encode(value).byteLength > CONTEXT_USAGE_SNAPSHOT_MAX_BYTES
		)
			return null;
		try {
			value = JSON.parse(value);
		} catch {
			return null;
		}
	}
	const input = record(value);
	if (
		!input ||
		!boundedString(input.requestId, 128) ||
		!boundedString(input.startedAt, 64) ||
		!Number.isFinite(Date.parse(input.startedAt)) ||
		(input.source !== "upstream" && input.source !== "usage" && input.source !== "estimate")
	)
		return null;
	const percentage = nullableNumber(input.percentage);
	const contextWindow = nullableNumber(input.contextWindow, true);
	const occupiedTokens = nullableNumber(input.occupiedTokens);
	if (percentage === undefined || contextWindow === undefined || occupiedTokens === undefined)
		return null;
	const inputCharacters =
		input.inputCharacters == null ? null : readInputCharacters(input.inputCharacters);
	const composition = input.composition == null ? null : readComposition(input.composition);
	if (
		(input.inputCharacters != null && !inputCharacters) ||
		(input.composition != null && !composition)
	)
		return null;
	return {
		requestId: input.requestId,
		startedAt: input.startedAt,
		source: input.source,
		percentage,
		contextWindow,
		...(input.contextWindowReported === true && { contextWindowReported: true as const }),
		occupiedTokens,
		inputCharacters,
		composition,
	};
}

/** Rows older than snapshots: a bare percentage, which came from tokens over the window. */
export const LEGACY_CONTEXT_USAGE_REQUEST_ID = "legacy";

/**
 * The same occupancy against the window in force now. The tokens in use are a fact of the
 * request; the window is a setting that may have changed since.
 */
export function withContextWindow(
	snapshot: ContextUsageSnapshot,
	contextWindow: number | null | undefined,
): ContextUsageSnapshot {
	const { percentage, occupiedTokens } = snapshot;
	if (
		!contextWindow ||
		snapshot.contextWindowReported ||
		snapshot.contextWindow === contextWindow ||
		occupiedTokens == null
	)
		return snapshot;
	// A gateway percentage is measured against the gateway's own window. What follows the local
	// one is the token count estimated from it.
	if (
		snapshot.source === "upstream" &&
		percentage != null &&
		snapshot.requestId !== LEGACY_CONTEXT_USAGE_REQUEST_ID
	)
		return { ...snapshot, contextWindow, occupiedTokens: (percentage * contextWindow) / 100 };
	return { ...snapshot, contextWindow, percentage: (occupiedTokens / contextWindow) * 100 };
}
