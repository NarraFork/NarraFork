/** Kept dependency-free so permission gates never load the preview compiler. */
export const CANVAS_TOOL_NAME = "Canvas";
/** The name used before the rename. Stored calls, blocks and settings are never rewritten. */
export const LEGACY_CANVAS_TOOL_NAME = "GenUI";
/** Every name a stored Canvas call can carry. Readers must accept both, writers use the first. */
export const CANVAS_TOOL_NAMES = [CANVAS_TOOL_NAME, LEGACY_CANVAS_TOOL_NAME] as const;
/** The same list for raw SQL: `tool_name IN ${CANVAS_TOOL_NAMES_SQL}`. */
export const CANVAS_TOOL_NAMES_SQL = `('${CANVAS_TOOL_NAMES.join("','")}')`;

export function isCanvasToolName(name: unknown): name is (typeof CANVAS_TOOL_NAMES)[number] {
	return name === CANVAS_TOOL_NAME || name === LEGACY_CANVAS_TOOL_NAME;
}
export const GEN_UI_KIT_GUIDANCE =
	"Do not suggest a component kit. Only build or update one if the user explicitly requests a prototype matching this project's UI and you determine the real components are needed. Reuse an existing kit when possible.";
export const GEN_UI_ACTIONS = [
	"create",
	"show",
	"render",
	"request",
	"artifact",
	"inspect",
	"kit_status",
	"kit_build",
] as const;
export type GenUiToolAction = (typeof GEN_UI_ACTIONS)[number];

/** Always pass the whole input at permission boundaries. Displaying a local preview is
 * a read, but replacing an explicitly selected delivery is a write even without disk IO.
 * `request` has a separate question capability check. Unknown actions fail closed. */
export function isGenUiReadAction(input: unknown): boolean {
	const args = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
	const action = args ? args.action : input;
	if (action === "artifact")
		return (
			!!args &&
			typeof args.artifactId === "string" &&
			!!args.artifactId &&
			typeof args.handoffId === "string" &&
			!!args.handoffId &&
			args.writeBack === undefined &&
			args.title === undefined &&
			args.description === undefined &&
			args.usage === undefined
		);
	if (
		args?.artifactId !== undefined ||
		args?.handoffId !== undefined ||
		args?.writeBack !== undefined
	)
		return false;
	return (
		action === "show" || action === "render" || action === "request" || action === "kit_status"
	);
}

/** Inline card heights. Fixed per size so the chat can lay rows out without measuring. */
export const GEN_UI_INLINE_HEIGHTS = Object.freeze({ sm: 240, md: 400, lg: 580 });
export type GenUiInlineSize = keyof typeof GEN_UI_INLINE_HEIGHTS;

export function readGenUiInlineSize(value: unknown): GenUiInlineSize {
	return value === "sm" || value === "lg" ? value : "md";
}

/**
 * How the agent loop reads a call's arguments while the model is still writing them:
 * `short` fields are extracted whole, `large` ones are forwarded delta by delta. `source`
 * is the UI itself; the short fields decide the card's kind and height before it starts.
 */
export const GEN_UI_STREAM_FIELDS = Object.freeze({
	short: ["action", "title", "size"],
	large: ["source"],
});
