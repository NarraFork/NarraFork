/** A live, permission-checked source. The three provenance fields are also the legacy address. */
export interface CanvasRef {
	canvasId?: string;
	narratorId: string;
	toolUseId: string;
	toolCallId: string;
}

/** The published artifact owns the identity. Neither a view nor a tool receipt owns it. */
export type CanvasLocator = { canvasId: string } | CanvasRef;
export interface CanvasViewOptions {
	targetNarratorId?: string;
	requestId?: string;
	assignmentVersion?: number;
}
export type CanvasLink = CanvasLocator & CanvasViewOptions;

export const CANVAS_LINK_PREFIX = "nf-canvas://open?";
const id = /^[A-Za-z0-9_-]{1,200}$/;
export function isCanvasNarratorId(value: unknown): value is string {
	return typeof value === "string" && id.test(value);
}
export const isCanvasId = isCanvasNarratorId;

// Both call identifiers are opaque. Use encoded fields, never unescaped path segments.
const isCallId = (value: unknown) =>
	typeof value === "string" && /^[^\s\p{C}]{1,200}$/u.test(value);

export function isCanvasRef(value: unknown): value is CanvasRef {
	if (!value || typeof value !== "object") return false;
	const ref = value as CanvasRef;
	return (
		(ref.canvasId === undefined || isCanvasId(ref.canvasId)) &&
		isCanvasNarratorId(ref.narratorId) &&
		isCallId(ref.toolCallId) &&
		isCallId(ref.toolUseId)
	);
}

/** Strip optional navigation data before resolving access, never treat it as a grant. */
export function canvasLocator(link: CanvasLink): CanvasLocator {
	if (link.canvasId !== undefined) return { canvasId: link.canvasId };
	if (!isCanvasRef(link)) throw new TypeError("Invalid canvas reference");
	const { narratorId, toolUseId, toolCallId } = link;
	return { narratorId, toolUseId, toolCallId };
}

export function canvasHref(link: CanvasLink): string {
	const address = canvasLocator(link);
	const params = new URLSearchParams(
		isCanvasRef(address)
			? {
					narratorId: address.narratorId,
					toolUseId: address.toolUseId,
					toolCallId: address.toolCallId,
				}
			: { id: address.canvasId },
	);
	const { targetNarratorId, requestId, assignmentVersion } = link;
	if (targetNarratorId !== undefined) params.set("target", targetNarratorId);
	if (requestId !== undefined || assignmentVersion !== undefined) {
		if (
			!requestId ||
			!Number.isSafeInteger(assignmentVersion) ||
			!assignmentVersion ||
			assignmentVersion < 1
		)
			throw new TypeError("Incomplete canvas assignment");
		params.set("requestId", requestId);
		params.set("assignmentVersion", String(assignmentVersion));
	}
	return CANVAS_LINK_PREFIX + params.toString();
}

export function parseCanvasHref(href: string): CanvasLink | null {
	if (
		typeof href !== "string" ||
		href.length > 2048 ||
		!href.startsWith(CANVAS_LINK_PREFIX) ||
		href.includes("#")
	)
		return null;
	const params = new URLSearchParams(href.slice(CANVAS_LINK_PREFIX.length));
	const target = params.get("target");
	const requestId = params.get("requestId");
	const version = params.get("assignmentVersion");
	const options: CanvasViewOptions = {};
	if (target !== null) {
		if (!isCanvasNarratorId(target)) return null;
		options.targetNarratorId = target;
	}
	if (requestId !== null || version !== null) {
		if (
			!requestId ||
			!id.test(requestId) ||
			!version ||
			!/^[1-9]\d*$/.test(version) ||
			!Number.isSafeInteger(Number(version))
		)
			return null;
		options.requestId = requestId;
		options.assignmentVersion = Number(version);
	}
	const canvasId = params.get("id");
	// Exact parameter counts reject duplicated, mixed old/new, or ambiguous destinations.
	if (params.size !== (canvasId === null ? 3 : 1) + Object.keys(options).length) return null;
	if (canvasId !== null) return isCanvasId(canvasId) ? { canvasId, ...options } : null;
	const ref = {
		narratorId: params.get("narratorId"),
		toolUseId: params.get("toolUseId"),
		toolCallId: params.get("toolCallId"),
	};
	return isCanvasRef(ref) ? { ...ref, ...options } : null;
}
