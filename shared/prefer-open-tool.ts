import { resolveToolRowStatusMark } from "./tool-row-status";

/**
 * Tools whose card detail is OPERATIONAL content the reader must see or act on.
 *
 * Unlike `lodExempt` (running / streaming / pending permission / pinned tasks),
 * these cards are only DEFAULT-EXPANDED: a reader fold still wins. They also stay
 * out of the L1/L2 activity fold so the form/question/plan is not reduced to a
 * trace row the reader has to hunt for.
 *
 * Name-based on purpose: category `"plan"` also covers `EnterPlanMode`, which
 * carries little operational body and must not inherit ExitPlanMode's always-open
 * default. Measure's category twin therefore stays `"ask"` only — the adapter
 * stamps `preferOpen` from the tool NAME.
 */
const PREFER_OPEN_TOOL_NAMES = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** True when a tool call should default-open at every LOD (still collapsible). */
export function isPreferOpenTool(
	tool: {
		toolName: string;
		status?: string | null;
		inputJson?: unknown;
		outputJson?: unknown;
		_metadata?: unknown;
	},
	policy?: { compactAuxiliaryContent?: boolean; questionStatus?: string },
): boolean {
	if (tool.toolName === "GenUI") {
		const mark = resolveToolRowStatusMark(tool.status);
		if (mark === "failed" || mark === "cancelled" || tool.status === "interrupted") return false;
		if (!policy?.compactAuxiliaryContent) return true;
		// A successful request means the question was created, not answered. Keep its
		// position even before the inbox loads. Only the detail classifier can mount
		// the card, and only with a valid host receipt and a visible tool row.
		const action = objectValue(tool.inputJson).action;
		if (action === "request" || action === "render" || action === "show" || action === undefined)
			return true;
		if (action !== "kit_build") return false;
		const metadata = objectValue(objectValue(tool.outputJson)._metadata ?? tool._metadata);
		const kitRequest = objectValue(objectValue(metadata.genUiKit).request);
		return !isTerminal(tool.status) || kitRequest.state === "pending";
	}
	if (policy?.compactAuxiliaryContent) {
		const input = objectValue(tool.inputJson);
		if (tool.toolName === "AskUserQuestion") {
			const mark = resolveToolRowStatusMark(tool.status);
			if (mark === "failed" || mark === "cancelled" || tool.status === "interrupted") return false;
			// Only the persisted call can determine a historical card's fold and grouping.
			// The inbox can arrive pages later; its live status changes the slot, not the
			// layout. Async success is only an acknowledgement, not proof of an answer.
			if (Object.keys(objectValue(input.answers)).length > 0) return false;
			// A terminal WS patch can precede its complete arguments. Keep that
			// occurrence addressable until the exact ledger lookup can identify it.
			if (
				input.async === true ||
				input._streamingChars != null ||
				input._truncated === true ||
				(Object.keys(input).length === 0 &&
					(tool.status === "success" || tool.status === "completed"))
			)
				return true;
			return !isTerminal(tool.status);
		}
		if (tool.toolName === "ExitPlanMode") return !isTerminal(tool.status);
	}
	if (PREFER_OPEN_TOOL_NAMES.has(tool.toolName)) return true;
	// A question wait is an answer surface, not an ordinary task-status card.
	const input = tool.inputJson;
	// Outline Ask also records answers and withdrawals; only new questions are an
	// answer surface. Keep those calls separate from activity traces at every LOD.
	if (tool.toolName === "Ask") {
		return (
			typeof input === "object" &&
			input !== null &&
			"questions" in input &&
			Array.isArray(input.questions) &&
			input.questions.length > 0 &&
			!("withdraw" in input) &&
			!("answered" in input)
		);
	}
	return (
		tool.toolName === "Await" &&
		(tool.status === "running" || tool.status === "executing") &&
		typeof input === "object" &&
		input !== null &&
		"type" in input &&
		input.type === "question"
	);
}

function objectValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function isTerminal(status?: string | null): boolean {
	return (
		status != null &&
		["success", "fail", "error", "denied", "cancelled", "interrupted", "completed"].includes(status)
	);
}

/** Category-level twin for measure inputs that carry `category` instead of the name. */
export function prefersOpenToolCategory(category: string | undefined): boolean {
	// Deliberately not `"plan"`: see module doc — EnterPlanMode shares that category.
	return category === "ask";
}
