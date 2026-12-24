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

const DESCRIPTION =
	"Control the desktop of the machine NarraFork runs on (the NarraFork host) through " +
	"open-computer-use: list apps, read an app's accessibility tree and screenshot, click, type, " +
	"press keys, scroll, drag and set values. It never controls a remote device: in a session " +
	"whose default device is not the host it refuses to run. Calls of different sessions take turns.\n\n" +
	"An administrator turns desktop control on once with a switch; after that no call asks for approval. " +
	"While it is off, any call that needs the desktop shows that switch in this conversation and waits " +
	"for the person, so to offer the switch just make the first call you need (list_apps). Do so only " +
	"when the person's task needs the desktop, and if they decline, do not call again until they ask.\n\n" +
	"Workflow:\n" +
	'1. "list_apps" to find the app name or bundle id.\n' +
	'2. "get_app_state" with app to get the element tree (each element has an element_index) ' +
	"and a screenshot.\n" +
	"3. Act on an element_index from the latest result (click, set_value, scroll, " +
	"perform_secondary_action), or use coordinates only when the tree lacks the target.\n" +
	"4. Every action already returns the app's new element tree and screenshot, so go straight on with " +
	"the indexes in it; older indexes are not valid. Call get_app_state again only when an action " +
	"failed, when its result came too early to show the change, or for another app or window.\n" +
	'5. When you already know the next actions, send them together with "run_steps" instead of one ' +
	"call each: it saves a full round trip per action. Fill a form, or focus a field, clear it, type " +
	"and submit, in one call. Stop the list where you need to see the result first, such as before " +
	"picking from a menu or dialog that a step opens.\n\n" +
	"If an action reports that its outcome is unknown or that it may already have been delivered, " +
	"call get_app_state to check before repeating it. Actions are never retried automatically. A " +
	"timed-out or stopped action also stops open-computer-use, and every earlier element_index with it.\n\n" +
	"Actions:\n" +
	'- "list_apps": running and launchable apps\n' +
	'- "get_app_state": element tree + screenshot of app. text_limit (positive integer ' +
	'or "max", default 500 chars), max_tree_nodes, max_tree_depth, include_ax, include_screenshot ' +
	"(at least one of the two must stay true), window_id (macOS/Windows; from list_windows)\n" +
	'- "list_windows": windows of a running app with their window_id (macOS/Windows only)\n' +
	'- "click": element_index, or x/y coordinates; click_count, mouse_button (left/right/middle), ' +
	"click_method (auto/accessibility/app_post/sky_click/global). click_method=global moves the " +
	"real pointer and only works when the NarraFork process was started with " +
	"OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1\n" +
	'- "perform_secondary_action": run an element\'s named accessibility action; pass the action ' +
	"name as secondary_action (forwarded to open-computer-use as its `action` argument). On Windows " +
	'"SetFocus" works on any element, listed or not: it gives it the keyboard and brings its window ' +
	"to the front\n" +
	'- "scroll": element_index + direction (up/down/left/right), optional pages\n' +
	'- "drag": from_x/from_y to to_x/to_y\n' +
	'- "type_text": type text into the focused element; key_method (auto/sky_key)\n' +
	'- "press_key": key in xdotool syntax, e.g. "Return", "Tab", "ctrl+a", "super+c"; key_method ' +
	"(auto/sky_key/global). On Windows a combination is pressed with real keys, which only reach the " +
	'window in front, so "SetFocus" the element that should get them first; key_method=global ' +
	"(Windows only) does the same for a single key that an app ignores\n" +
	'- "set_value": set an element\'s value directly (preferred over typing when supported)\n' +
	`- "run_steps": app + steps, up to ${MAX_STEPS} actions on that app in order, each written like a ` +
	"single call without app: " +
	'[{"action":"click","element_index":"5"},{"action":"type_text","text":"hello"},' +
	'{"action":"press_key","key":"Return"}]. ' +
	`Steps can be ${STEP_ACTIONS.join(", ")}. Every element_index is one from the latest result ` +
	"before this call; elements that move meanwhile are followed. It stops at the first step that " +
	"fails, says which steps were carried out, and returns the app's state once, at the end\n" +
	'- "status": whether the switch is on, which open-computer-use executable was found and whether this session\'s process ' +
	"is running; starts nothing\n" +
	'- "close": stop this session\'s open-computer-use process; its element indexes are discarded\n\n' +
	"Requirements: open-computer-use must be installed on the host (npm i -g open-computer-use). " +
	"macOS needs Accessibility and Screen Recording permission (run open-computer-use doctor once). " +
	"It needs a logged-in desktop session: a NarraFork started over plain SSH or as a service " +
	"without a display (no DISPLAY/WAYLAND_DISPLAY on Linux) cannot use it. Treat the desktop as the " +
	"user's real session and ask before sending, deleting, purchasing or other externally visible changes.";

/** The fields of the actions a step can be, in both the single call and `steps`. */
const STEP_PROPERTIES = {
	element_index: {
		description: "Element index from the latest result for this app",
		type: "string",
	},
	x: { description: "Click x coordinate (window-relative)", type: "number" },
	y: { description: "Click y coordinate (window-relative)", type: "number" },
	click_count: { description: "Number of clicks, e.g. 2 for a double click", type: "integer" },
	mouse_button: { type: "string", enum: ["left", "right", "middle"] },
	click_method: {
		type: "string",
		enum: ["auto", "accessibility", "app_post", "sky_click", "global"],
	},
	secondary_action: {
		description:
			"perform_secondary_action only: the element action name (sent upstream as `action`)",
		type: "string",
	},
	direction: { type: "string", enum: ["up", "down", "left", "right"] },
	pages: { description: "Scroll distance in pages", type: "number" },
	from_x: { type: "number" },
	from_y: { type: "number" },
	to_x: { type: "number" },
	to_y: { type: "number" },
	text: { description: "type_text: text to type", type: "string" },
	key: {
		description: 'press_key: key in xdotool syntax, e.g. "Return", "ctrl+a"',
		type: "string",
	},
	key_method: {
		description: "auto (default), sky_key (macOS), or global (press_key on Windows: real keys)",
		type: "string",
		enum: ["auto", "sky_key", "global"],
	},
	value: { description: "set_value: the value to set", type: "string" },
} as const;

const RAW_JSON_SCHEMA = {
	type: "object",
	properties: {
		action: {
			description: "What to do on the NarraFork host's desktop",
			type: "string",
			enum: ACTIONS,
		},
		app: {
			description: "App name or bundle identifier as returned by list_apps",
			type: "string",
		},
		...STEP_PROPERTIES,
		steps: {
			description: "run_steps: the actions to carry out in order",
			type: "array",
			minItems: 1,
			maxItems: MAX_STEPS,
			items: {
				type: "object",
				properties: { action: { type: "string", enum: STEP_ACTIONS }, ...STEP_PROPERTIES },
				required: ["action"],
				additionalProperties: false,
			},
		},
		text_limit: {
			description: 'get_app_state: characters of text per element, a positive integer or "max"',
			anyOf: [
				{ type: "integer", minimum: 1 },
				{ type: "string", enum: ["max"] },
			],
		},
		max_tree_nodes: { type: "integer", minimum: 1 },
		max_tree_depth: { type: "integer", minimum: 1 },
		include_ax: { description: "get_app_state: include the element tree", type: "boolean" },
		include_screenshot: { description: "get_app_state: include a screenshot", type: "boolean" },
		window_id: {
			description: "get_app_state: window to observe, from list_windows (macOS/Windows)",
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
		action: z.enum(ACTIONS).describe("What to do on the NarraFork host's desktop"),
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
