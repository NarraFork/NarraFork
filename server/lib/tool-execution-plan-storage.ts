/**
 * tool-execution-plan-storage.ts — how `narrator_tool_calls.execution_targets_json` is stored.
 *
 * A tool call records where it ran twice: as the flat columns (`execution_device_id`,
 * `execution_cwd`, `execution_path_flavor`, `resolved_file_path`, `canonical_file_path`,
 * `runtime_generation`, `device_selection_source`), which describe the PRIMARY target, and as
 * the structured value in `execution_targets_json` (a plan, a legacy target array, or a legacy
 * bare target). Storing the primary target in full in both places made the JSON column most of
 * a small row's bytes (several hundred bytes a call, repeated across hundreds of thousands of
 * calls), so the column stores a target that the flat columns already describe exactly as the
 * marker string {@link ROW_TARGET} instead:
 *
 * - Writers pass the value through {@link compactStoredExecutionTargets} with the flat columns
 *   written in the same update. A value is compacted only when EVERY target in it equals the
 *   flat reconstruction (the usual single-target plan, array or bare target), so nothing the
 *   flat columns cannot rebuild is lost. A value with any other target (a multi-endpoint plan
 *   with a secondary target) is stored in full.
 * - Readers pass the stored value through {@link expandStoredExecutionTargets} with the same
 *   row's flat columns before interpreting it, and get the full value back.
 *
 * Builds that predate the marker read it as "no target" (it is not an object). Their readers
 * fall back to the flat columns only when no target object survives, which is why a value is
 * compacted all or nothing: a compacted value has no target object left, so an older build
 * (after a downgrade, or importing an archive) reads exactly the primary target the flat
 * columns describe. Plans keep their shape (kind, primaryKey, endpoint keys and operations), so
 * the marker only ever stands in for a target object.
 *
 * No imports, so worker readers can use it.
 */

/** Stands in for a target that the row's flat columns describe exactly. */
export const ROW_TARGET = "row";

/** The flat execution columns of a `narrator_tool_calls` row, as Drizzle reads them. */
export type FlatExecutionTargetColumns = {
	executionDeviceId?: string | null;
	executionCwd?: string | null;
	executionPathFlavor?: string | null;
	resolvedFilePath?: string | null;
	canonicalFilePath?: string | null;
	runtimeGeneration?: number | null;
	deviceSelectionSource?: string | null;
};

/** A stored target as both readers and writers normalize it. */
export type StoredExecutionTarget = {
	deviceId: string;
	backendKind: "local" | "remote";
	cwd: string;
	pathFlavor?: "posix" | "windows" | "spec";
	lexicalPath?: string;
	resolvedFilePath?: string;
	canonicalPath?: string;
	runtimeGeneration?: number;
	selectionSource: "explicit" | "session_default" | "local_default";
};

function isSelectionSource(value: unknown): value is StoredExecutionTarget["selectionSource"] {
	return value === "explicit" || value === "session_default" || value === "local_default";
}

function isPathFlavor(value: unknown): value is NonNullable<StoredExecutionTarget["pathFlavor"]> {
	return value === "posix" || value === "windows" || value === "spec";
}

/** Whether a stored value is a complete target object. */
export function isStoredExecutionTarget(value: unknown): value is StoredExecutionTarget {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const target = value as Partial<StoredExecutionTarget>;
	return (
		typeof target.deviceId === "string" &&
		(target.backendKind === "local" || target.backendKind === "remote") &&
		typeof target.cwd === "string" &&
		isSelectionSource(target.selectionSource)
	);
}

/**
 * The canonical form of a target: a fixed key order, `lexicalPath` and its legacy alias
 * `resolvedFilePath` both set from whichever is present, and absent optional fields left out.
 * The same normalization the persistence layer applies before it compares or stores a target.
 */
export function normalizeStoredExecutionTarget(
	target: StoredExecutionTarget,
): StoredExecutionTarget {
	const lexicalPath = target.lexicalPath ?? target.resolvedFilePath;
	return {
		deviceId: target.deviceId,
		backendKind: target.backendKind,
		cwd: target.cwd,
		...(target.pathFlavor !== undefined && { pathFlavor: target.pathFlavor }),
		...(lexicalPath !== undefined && { lexicalPath, resolvedFilePath: lexicalPath }),
		...(target.canonicalPath !== undefined && { canonicalPath: target.canonicalPath }),
		...(target.runtimeGeneration !== undefined && {
			runtimeGeneration: target.runtimeGeneration,
		}),
		selectionSource: target.selectionSource,
	};
}

/**
 * The primary target the flat columns describe, or undefined when they pin none (no device or
 * no cwd: such rows never had an identity to reconstruct). A missing selection source is derived
 * from the device kind, as the permission layer does for rows written before that column.
 */
export function flatExecutionTarget(
	row: FlatExecutionTargetColumns,
): StoredExecutionTarget | undefined {
	if (!row.executionDeviceId || !row.executionCwd) return undefined;
	const lexicalPath = row.resolvedFilePath || undefined;
	return normalizeStoredExecutionTarget({
		deviceId: row.executionDeviceId,
		backendKind: row.executionDeviceId === "local" ? "local" : "remote",
		cwd: row.executionCwd,
		...(isPathFlavor(row.executionPathFlavor) && { pathFlavor: row.executionPathFlavor }),
		...(lexicalPath !== undefined && { lexicalPath }),
		...(row.canonicalFilePath ? { canonicalPath: row.canonicalFilePath } : {}),
		...(typeof row.runtimeGeneration === "number" && {
			runtimeGeneration: row.runtimeGeneration,
		}),
		selectionSource: isSelectionSource(row.deviceSelectionSource)
			? row.deviceSelectionSource
			: row.executionDeviceId === "local"
				? "local_default"
				: "session_default",
	});
}

/**
 * The flat column values that describe `target`, in the form the target writer stores them.
 * Compaction compares against the flat reconstruction of exactly these values.
 */
export function flatColumnsForTarget(target: StoredExecutionTarget): {
	executionDeviceId: string;
	executionCwd: string;
	executionPathFlavor: StoredExecutionTarget["pathFlavor"] | null;
	resolvedFilePath: string | null;
	canonicalFilePath: string | null;
	runtimeGeneration: number | null;
	deviceSelectionSource: StoredExecutionTarget["selectionSource"];
} {
	const normalized = normalizeStoredExecutionTarget(target);
	return {
		executionDeviceId: normalized.deviceId,
		executionCwd: normalized.cwd,
		executionPathFlavor: normalized.pathFlavor ?? null,
		// The lexical projection: old clients must not mistake a canonical path for the one
		// the user supplied.
		resolvedFilePath: normalized.lexicalPath ?? null,
		canonicalFilePath: normalized.canonicalPath ?? null,
		runtimeGeneration: normalized.runtimeGeneration ?? null,
		deviceSelectionSource: normalized.selectionSource,
	};
}

function sameTarget(a: StoredExecutionTarget, b: StoredExecutionTarget): boolean {
	return (
		JSON.stringify(normalizeStoredExecutionTarget(a)) ===
		JSON.stringify(normalizeStoredExecutionTarget(b))
	);
}

/** One stored target slot (a plan endpoint's target, an array element, or the bare value). */
function compactTarget(value: unknown, flat: StoredExecutionTarget | undefined): unknown {
	if (!isStoredExecutionTarget(value)) return value;
	if (flat && sameTarget(value, flat)) return ROW_TARGET;
	return value;
}

function expandTarget(value: unknown, flat: StoredExecutionTarget | undefined): unknown {
	if (value === ROW_TARGET) return flat ?? value;
	return value;
}

function mapStoredTargets(
	value: unknown,
	map: (target: unknown) => unknown,
): { changed: boolean; value: unknown } {
	if (Array.isArray(value)) {
		const next = value.map(map);
		return { changed: next.some((target, index) => target !== value[index]), value: next };
	}
	if (
		value &&
		typeof value === "object" &&
		Array.isArray((value as { endpoints?: unknown }).endpoints)
	) {
		const plan = value as { endpoints: unknown[] };
		let changed = false;
		const endpoints = plan.endpoints.map((endpoint) => {
			if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) return endpoint;
			const target = (endpoint as { target?: unknown }).target;
			const next = map(target);
			if (next === target) return endpoint;
			changed = true;
			return { ...(endpoint as Record<string, unknown>), target: next };
		});
		return changed ? { changed, value: { ...plan, endpoints } } : { changed, value };
	}
	const next = map(value);
	return { changed: next !== value, value: next };
}

/**
 * The value to store in `execution_targets_json` for a row whose flat columns are `row`: when
 * every target in it is one those columns describe exactly, each becomes {@link ROW_TARGET};
 * otherwise (no target, or any target the flat columns cannot rebuild) it is stored as given.
 */
export function compactStoredExecutionTargets(
	value: unknown,
	row: FlatExecutionTargetColumns,
): unknown {
	const flat = flatExecutionTarget(row);
	if (!flat) return value;
	let keepsFullTarget = false;
	const mapped = mapStoredTargets(value, (target) => {
		const next = compactTarget(target, flat);
		if (isStoredExecutionTarget(next)) keepsFullTarget = true;
		return next;
	});
	return mapped.changed && !keepsFullTarget ? mapped.value : value;
}

/**
 * The full stored value for a row whose flat columns are `row`: every {@link ROW_TARGET}
 * becomes the target those columns describe. A row whose flat columns pin no target keeps the
 * marker, which every reader then treats as "no target" (as a build without this module does).
 */
export function expandStoredExecutionTargets(
	value: unknown,
	row: FlatExecutionTargetColumns,
): unknown {
	if (value === null || value === undefined) return value;
	let flat: StoredExecutionTarget | undefined;
	let resolved = false;
	const flatOnce = () => {
		if (!resolved) {
			flat = flatExecutionTarget(row);
			resolved = true;
		}
		return flat;
	};
	return mapStoredTargets(value, (target) =>
		target === ROW_TARGET ? expandTarget(target, flatOnce()) : target,
	).value;
}
