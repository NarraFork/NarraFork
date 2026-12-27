import { z } from "zod/v4";
import { COMPUTER_USE_DISABLED_MESSAGE, isComputerUseEnabled } from "../../computer-use/access";
import {
	missingComputerUseBinaryMessage,
	resolveComputerUseBinary,
} from "../../computer-use/binary";
import { formatComputerUseResult } from "../../computer-use/result";
import {
	callComputerUseSteps,
	callComputerUseTool,
	closeComputerUseSession,
	getComputerUseSessionStatus,
} from "../../computer-use/session";
import { logger } from "../../logger";
import { LOCAL_DEVICE_ID } from "../execution/backend";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";
import { looseNumber, normalizeNumber } from "./number-param";

/**
 * ComputerUse: desktop control on the NarraFork host through open-computer-use (OCU).
 *
 * OCU is a stdio MCP server the user installs; this tool only finds and drives it
 * (`server/lib/computer-use/`). It deliberately has no `device` parameter and no
 * execution routing: the desktop it controls is the one of the machine NarraFork runs on,
 * so a session whose default device is remote is refused instead of silently acting here.
 *
 * One administrator switch (`computer-use/access.ts`) decides whether it runs. While it is on no
 * call asks for approval; while it is off a call shows the switch in the conversation and waits
 * (`narrator-permission.ts`). Both the switch and the role are checked again through
 * `ctx.assertFinalExecutionPermission` after the wait for the desktop.
 */

const FORWARDED_ACTIONS = [
	"list_apps",
	"get_app_state",
	"click",
	"perform_secondary_action",
	"scroll",
	"drag",
	"type_text",
	"press_key",
	"set_value",
	"list_windows",
] as const;

const ACTIONS = [...FORWARDED_ACTIONS, "run_steps", "status", "close"] as const;

/** What `run_steps` can carry out: the actions that act on one app. */
const STEP_ACTIONS = [
	"click",
	"perform_secondary_action",
	"scroll",
	"drag",
	"type_text",
	"press_key",
	"set_value",
] as const satisfies readonly ForwardedAction[];

/** Keeps other sessions' two-minute wait for the desktop realistic. */
const MAX_STEPS = 20;

type Action = (typeof ACTIONS)[number];
type ForwardedAction = (typeof FORWARDED_ACTIONS)[number];

const SUPPORTED_PLATFORMS = new Set(["darwin", "linux", "win32"]);

/**
 * The fields each action accepts, mirroring the upstream tool schemas (all of which are
 * `additionalProperties: false`). `secondary_action` is our name for upstream's `action`
 * argument of `perform_secondary_action`, which would otherwise collide with our own
 * `action` field; it is renamed back when forwarded.
 */
const ACTION_FIELDS: Record<Action, readonly string[]> = {
	list_apps: [],
	get_app_state: [
		"app",
		"window_id",
		"text_limit",
		"max_tree_nodes",
		"max_tree_depth",
		"include_ax",
		"include_screenshot",
	],
	click: ["app", "element_index", "x", "y", "click_count", "mouse_button", "click_method"],
	perform_secondary_action: ["app", "element_index", "secondary_action"],
	scroll: ["app", "element_index", "direction", "pages"],
	drag: ["app", "from_x", "from_y", "to_x", "to_y"],
	type_text: ["app", "text", "key_method"],
	press_key: ["app", "key", "key_method"],
	set_value: ["app", "element_index", "value"],
	list_windows: ["app"],
	run_steps: ["app", "steps"],
	status: [],
	close: [],
};

const REQUIRED_FIELDS: Record<Action, readonly string[]> = {
	list_apps: [],
	get_app_state: ["app"],
	click: ["app"],
	perform_secondary_action: ["app", "element_index", "secondary_action"],
	scroll: ["app", "element_index", "direction"],
	drag: ["app", "from_x", "from_y", "to_x", "to_y"],
	type_text: ["app", "text"],
	press_key: ["app", "key"],
	set_value: ["app", "element_index", "value"],
	list_windows: ["app"],
	run_steps: ["app", "steps"],
	status: [],
	close: [],
};

const ALL_FIELDS = new Set(Object.values(ACTION_FIELDS).flat());

const DESCRIPTION = `Control the desktop of the machine NarraFork runs on (the NarraFork host), never a remote device: list apps, read an app's element tree and screenshot, click, type, press keys, scroll, drag and set values. Sessions take turns.

An administrator switches desktop control on once; after that no call asks for approval. While it is off, your first call shows the switch in the conversation and waits for the person. Call only when their task needs the desktop; if they decline, do not call again until they ask. It is the person's real session: ask before sending, deleting, buying or anything else others will see.

1. list_apps gives the app name or bundle id.
2. get_app_state returns the app's element tree, with an element_index for each element, and a screenshot.
3. Act on an element_index (click, set_value, scroll, perform_secondary_action). Use coordinates only when the tree lacks the target.
4. Every action returns the new tree and screenshot. Go on with those indexes; older ones are invalid. Call get_app_state again only when an action failed, its result came too early to show the change, or for another app or window.
5. When you know the next actions, send them together with run_steps, for example to fill in and submit a form: [{"action":"click","element_index":"5"},{"action":"type_text","text":"hello"},{"action":"press_key","key":"Return"}]. Every element_index in it is from the latest result before the call. It stops at the first step that fails and returns the app's state once, at the end. End the list where you need to see the result, such as before picking from a menu a step opens.

If an outcome is unknown or an action may already have been delivered, check with get_app_state before repeating it; nothing is retried automatically. A timed-out or stopped action also ends open-computer-use and all earlier indexes.

- set_value is better than typing where the element supports it.
- Windows: key combinations reach only the window in front. perform_secondary_action with secondary_action "SetFocus" works on any element and brings its window to the front.
- list_windows and window_id: macOS and Windows only.
- status reports the switch, the open-computer-use executable and this session's process, and starts nothing. close ends that process and discards its indexes.

Needs open-computer-use on the host (npm i -g open-computer-use) and a logged-in desktop, so not plain SSH or a service without a display. macOS also needs Accessibility and Screen Recording permission (open-computer-use doctor).`;

/** The fields of the actions a step can be, in both the single call and `steps`. */
const STEP_PROPERTIES = {
	element_index: {
		description: "From the latest result for this app",
		type: "string",
	},
	x: { description: "click: window-relative", type: "number" },
	y: { description: "click: window-relative", type: "number" },
	click_count: { description: "2 for a double click", type: "integer" },
	mouse_button: { type: "string", enum: ["left", "right", "middle"] },
	click_method: {
		description:
			"Default auto. global moves the real pointer and needs OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 on the host",
		type: "string",
		enum: ["auto", "accessibility", "app_post", "sky_click", "global"],
	},
	secondary_action: {
		description: "perform_secondary_action: the element's action name",
		type: "string",
	},
	direction: { type: "string", enum: ["up", "down", "left", "right"] },
	pages: { description: "scroll: distance", type: "number" },
	from_x: { type: "number" },
	from_y: { type: "number" },
	to_x: { type: "number" },
	to_y: { type: "number" },
	text: { description: "type_text", type: "string" },
	key: {
		description: 'press_key: xdotool syntax, e.g. "Return", "ctrl+a"',
		type: "string",
	},
	key_method: {
		description:
			"Default auto. sky_key: macOS. global: press_key on Windows with a real key, for an app that ignores it",
		type: "string",
		enum: ["auto", "sky_key", "global"],
	},
	value: { description: "set_value", type: "string" },
} as const;

/** The same fields without their descriptions, which the single call already gives. */
function stepFieldTypes(): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(STEP_PROPERTIES).map(([name, field]) => {
			const { description: _description, ...type } = field as { description?: string };
			return [name, type];
		}),
	);
}

const RAW_JSON_SCHEMA = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: ACTIONS,
		},
		app: {
			description: "Name or bundle id from list_apps",
			type: "string",
		},
		...STEP_PROPERTIES,
		steps: {
			description:
				"run_steps: the actions in order, each with the fields of a single call except app",
			type: "array",
			minItems: 1,
			maxItems: MAX_STEPS,
			items: {
				type: "object",
				properties: { action: { type: "string", enum: STEP_ACTIONS }, ...stepFieldTypes() },
				required: ["action"],
				additionalProperties: false,
			},
		},
		text_limit: {
			description: 'get_app_state: characters per element, default 500, or "max"',
			anyOf: [
				{ type: "integer", minimum: 1 },
				{ type: "string", enum: ["max"] },
			],
		},
		max_tree_nodes: { type: "integer", minimum: 1 },
		max_tree_depth: { type: "integer", minimum: 1 },
		include_ax: {
			description: "get_app_state: default true; keep this or include_screenshot on",
			type: "boolean",
		},
		include_screenshot: { description: "get_app_state: default true", type: "boolean" },
		window_id: {
			description: "get_app_state: from list_windows",
			type: "integer",
		},
	},
	required: ["action"],
	additionalProperties: false,
} as const;

const STEP_FIELDS = {
	// Models sometimes send an index as a number; upstream wants a string.
	element_index: z.union([z.string().min(1), z.number()]).optional(),
	x: looseNumber(),
	y: looseNumber(),
	click_count: looseNumber(),
	mouse_button: z.enum(["left", "right", "middle"]).optional(),
	click_method: z.enum(["auto", "accessibility", "app_post", "sky_click", "global"]).optional(),
	secondary_action: z.string().min(1).optional(),
	direction: z.enum(["up", "down", "left", "right"]).optional(),
	pages: looseNumber(),
	from_x: looseNumber(),
	from_y: looseNumber(),
	to_x: looseNumber(),
	to_y: looseNumber(),
	text: z.string().optional(),
	key: z.string().min(1).optional(),
	key_method: z.enum(["auto", "sky_key", "global"]).optional(),
	value: z.string().optional(),
};

/** What is wrong with one action's fields: ones it does not use, and ones it lacks. */
function fieldProblems(
	input: Record<string, unknown>,
	inStep: boolean,
): Array<{ field: string; message: string }> {
	const action = input.action as Action;
	// A step's app is the call's.
	const ofCall = (field: string) => !inStep || field !== "app";
	const allowed = ACTION_FIELDS[action].filter(ofCall);
	const problems: Array<{ field: string; message: string }> = [];
	for (const [field, value] of Object.entries(input)) {
		if (field === "action" || value === undefined || allowed.includes(field)) continue;
		if (!ALL_FIELDS.has(field)) continue;
		problems.push({
			field,
			message:
				`"${field}" is not used by action "${action}". ` +
				(allowed.length > 0 ? `It accepts: ${allowed.join(", ")}.` : "It takes no other fields."),
		});
	}
	for (const field of REQUIRED_FIELDS[action].filter(ofCall)) {
		if (input[field] === undefined)
			problems.push({ field, message: `Action "${action}" requires "${field}".` });
	}
	if (
		action === "click" &&
		input.element_index === undefined &&
		(input.x === undefined || input.y === undefined)
	) {
		problems.push({
			field: "element_index",
			message: 'Action "click" needs element_index, or both x and y.',
		});
	}
	return problems;
}

const PARAMETERS = z
	.object({
		action: z.enum(ACTIONS),
		app: z.string().min(1).optional(),
		...STEP_FIELDS,
		steps: z
			.array(z.object({ action: z.enum(STEP_ACTIONS), ...STEP_FIELDS }).strict())
			.min(1)
			.max(MAX_STEPS)
			.optional(),
		text_limit: z.union([z.literal("max"), z.coerce.number()]).optional(),
		max_tree_nodes: looseNumber(),
		max_tree_depth: looseNumber(),
		include_ax: z.boolean().optional(),
		include_screenshot: z.boolean().optional(),
		window_id: looseNumber(),
	})
	.strict()
	.superRefine((input, ctx) => {
		for (const { field, message } of fieldProblems(input, false))
			ctx.addIssue({ code: "custom", path: [field], message });
		for (const [i, step] of (input.steps ?? []).entries()) {
			for (const { field, message } of fieldProblems(step, true))
				ctx.addIssue({ code: "custom", path: ["steps", i, field], message });
		}
		if (input.include_ax === false && input.include_screenshot === false) {
			ctx.addIssue({
				code: "custom",
				path: ["include_screenshot"],
				message: "include_ax and include_screenshot cannot both be false.",
			});
		}
	});

function formatValidationError(error: z.ZodError): string {
	const lines = error.issues.slice(0, 8).map((issue) => {
		const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
		return `- ${where}${issue.message}`;
	});
	return `Invalid ComputerUse arguments; nothing was sent to the desktop.\n${lines.join("\n")}`;
}

/** Host-only gate; returns the refusal, or null when this session may control the host desktop. */
function hostRefusal(ctx: ToolContext): ToolResult | null {
	if (ctx.allowLocalExecution === false) {
		return {
			output:
				"This session may not run anything on the NarraFork host (OAuth policy), so ComputerUse " +
				"is unavailable.",
			isError: true,
		};
	}
	if (ctx.defaultDeviceId && ctx.defaultDeviceId !== LOCAL_DEVICE_ID) {
		return {
			output:
				"ComputerUse only controls the NarraFork host's desktop. This session runs on device " +
				`"${ctx.defaultDeviceId}"; switch back with SwitchDevice("local") or use a session on the host.`,
			isError: true,
		};
	}
	if (!SUPPORTED_PLATFORMS.has(process.platform)) {
		return {
			output:
				`ComputerUse is not supported on this host's platform (${process.platform}); ` +
				"open-computer-use runs on macOS, Linux and Windows.",
			isError: true,
		};
	}
	return null;
}

/** Normalize lenient inputs and rename fields into the upstream argument object. */
function upstreamArguments(
	action: ForwardedAction,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const field of ACTION_FIELDS[action]) {
		const raw = args[field];
		if (raw === undefined) continue;
		switch (field) {
			case "element_index":
				out.element_index = String(raw);
				break;
			case "secondary_action":
				out.action = raw;
				break;
			case "x":
			case "y":
			case "from_x":
			case "from_y":
			case "to_x":
			case "to_y":
			case "pages":
				out[field] = normalizeNumber(raw, { integer: false });
				break;
			case "click_count":
			case "max_tree_nodes":
			case "max_tree_depth":
				out[field] = normalizeNumber(raw, { min: 1 });
				break;
			case "window_id":
				out.window_id = normalizeNumber(raw, {});
				break;
			case "text_limit":
				out.text_limit = raw === "max" ? "max" : normalizeNumber(raw, { min: 1 });
				break;
			default:
				out[field] = raw;
		}
	}
	return out;
}

async function handleSteps(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
	const app = args.app as string;
	const steps = args.steps as Array<Record<string, unknown> & { action: ForwardedAction }>;
	const { done, failure, state } = await callComputerUseSteps(
		ctx.narratorId,
		app,
		steps.map((step) => ({ name: step.action, args: upstreamArguments(step.action, step) })),
		{ signal: ctx.signal, assertAllowed: ctx.assertFinalExecutionPermission },
	);
	const shaped = state ? await formatComputerUseResult(state, { app, action: "run_steps" }) : null;
	const metadata = { ...shaped?.metadata, stepsDone: done };
	if (failure === undefined) {
		return {
			...shaped,
			output: `All ${steps.length} steps were carried out. ${app} now:\n\n${shaped?.output ?? ""}`,
			metadata,
		};
	}
	logger.warn("ComputerUse step failed", {
		narratorId: ctx.narratorId,
		action: steps[done]?.action,
		step: done + 1,
		steps: steps.length,
		error: failure.slice(0, 500),
	});
	const range = (from: number, to: number) => (from === to ? `${to}` : `${from} to ${to}`);
	const before = `Carried out before it: ${done === 0 ? "nothing" : `step ${range(1, done)}`}`;
	const rest =
		done + 1 < steps.length ? `; not attempted: step ${range(done + 2, steps.length)}` : "";
	const now = shaped
		? `${app} now, with the indexes to go on with:\n\n${shaped.output}`
		: `Call get_app_state for ${app} before going on.`;
	return {
		output:
			`Step ${done + 1} of ${steps.length} (${steps[done]?.action}) did not succeed: ${failure}\n` +
			`${before}${rest}.\n\n${now}`,
		isError: true,
		// No image: Anthropic accepts only text in a failed result. The person still gets the preview.
		metadata,
		...(shaped?.truncated ? { truncated: true } : {}),
	};
}

async function handleStatus(ctx: ToolContext): Promise<ToolResult> {
	const lines = [
		`Desktop control switch: ${isComputerUseEnabled() ? "on" : "off"}`,
		`Platform: ${process.platform}`,
	];
	let found = false;
	try {
		const resolution = await resolveComputerUseBinary();
		if ("missing" in resolution) {
			lines.push(`Executable: not found. ${missingComputerUseBinaryMessage(resolution)}`);
		} else {
			found = true;
			lines.push(`Executable: ${resolution.path} (found via ${resolution.source})`);
		}
	} catch (error) {
		lines.push(`Executable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const status = getComputerUseSessionStatus(ctx.narratorId);
	lines.push(
		status.running
			? `This session's process: running${status.pid != null ? ` (pid ${status.pid})` : ""}`
			: "This session's process: not running (the next action starts it)",
		`Processes across all sessions: ${status.activeSessions} of at most ${status.maxSessions}`,
	);
	return {
		output: lines.join("\n"),
		metadata: { binaryFound: found, running: status.running },
	};
}

export const computerUseTool: ToolDefinition = {
	name: "ComputerUse",
	description: DESCRIPTION,
	rawJsonSchema: RAW_JSON_SCHEMA as unknown as Record<string, unknown>,
	parameters: PARAMETERS,
	formatValidationError,
	// The permission step never rewrites this tool's input, so a call that cannot run is
	// refused before anyone is shown the switch for it.
	validateBeforePermission: true,

	async execute(args, ctx): Promise<ToolResult> {
		const refusal = hostRefusal(ctx);
		if (refusal) return refusal;

		const action = args.action as Action;
		if (action === "status") return handleStatus(ctx);
		if (action === "close") {
			const closed = await closeComputerUseSession(ctx.narratorId);
			return {
				output: closed
					? "Stopped this session's open-computer-use process. The next action starts a new one; " +
						"call get_app_state before acting on elements."
					: "This session has no open-computer-use process running; nothing to close.",
			};
		}

		if (!isComputerUseEnabled()) return { output: COMPUTER_USE_DISABLED_MESSAGE, isError: true };
		const app = typeof args.app === "string" ? args.app : undefined;
		const assertAllowed = ctx.assertFinalExecutionPermission;
		// Fail closed: without the fence, a revocation during the wait for the desktop goes unseen.
		if (!assertAllowed) {
			return {
				output: "ComputerUse needs a final execution permission check, which this caller lacks.",
				isError: true,
			};
		}
		// Every look and action leaves a server log line, whatever the permission mode and
		// reflection level. Never what was typed.
		logger.info("ComputerUse: desktop call", {
			narratorId: ctx.narratorId,
			toolUseId: ctx.currentToolUseId,
			userId: ctx.userId,
			action,
			app,
			...(Array.isArray(args.steps) ? { steps: args.steps.map((step) => step.action) } : {}),
		});
		try {
			if (action === "run_steps") return await handleSteps(args, ctx);
			const { result, notice } = await callComputerUseTool(
				ctx.narratorId,
				action,
				upstreamArguments(action, args),
				{ signal: ctx.signal, assertAllowed },
			);
			const shaped = await formatComputerUseResult(result, { app, action });
			return notice ? { ...shaped, output: `${notice}\n\n${shaped.output}` } : shaped;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.warn("ComputerUse action failed", {
				narratorId: ctx.narratorId,
				action,
				error: message.slice(0, 500),
			});
			return { output: message, isError: true };
		}
	},
};
