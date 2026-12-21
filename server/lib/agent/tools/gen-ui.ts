import {
	GenUiRequestValidationError,
	validateGenUiRequestDefinition,
} from "@server/services/gen-ui/request-definition";
import { GEN_UI_DIRECTORY } from "@shared/gen-ui-files";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import type { GenUiRequestDefinition } from "@shared/gen-ui-request";
import { GEN_UI_ACTIONS, GEN_UI_TOOL_NAME, isGenUiReadAction } from "@shared/gen-ui-tool-policy";
import { QUESTION_CONTEXT_MAX_BYTES } from "@shared/question-protocol";
import { z } from "zod/v4";
import { targetPathSemantics } from "../execution/path-semantics";
import type { ToolDefinition } from "../types";

const REQUEST_USAGE =
	"Use {action:'request',title,context,size?,source} with a bound built-in input and a labelled Button onClick={submit()}. No path, wait or other actions.";

// Field order is the order the model emits them, and `source` streams into the chat
// while it is still being written: everything that sizes or labels the card must be
// declared (and therefore arrive) before it.
const genUiArguments = z
	.object({
		action: z.enum(GEN_UI_ACTIONS),
		prefix: z
			.string()
			.regex(/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,47}$/u)
			.optional(),
		path: z.string().min(1).max(4096).optional(),
		title: z.string().min(1).max(80).optional(),
		context: z.string().min(1).max(QUESTION_CONTEXT_MAX_BYTES).optional(),
		size: z.enum(["sm", "md", "lg"]).optional(),
		wait: z.boolean().optional(),
		toolUseId: z.string().min(1).max(200).optional(),
		toolCallId: z.string().min(1).max(200).optional(),
		width: z.number().int().min(240).max(1600).optional(),
		height: z.number().int().min(240).max(1200).optional(),
		theme: z.enum(["light", "dark"]).optional(),
		// Retired: still parsed so a call already in flight is answered, never honoured.
		skip_build: z.boolean().optional(),
		source: z.string().min(1).max(UI_MARKUP_LIMITS.sourceChars).optional(),
	})
	.strict()
	.superRefine((input, ctx) => {
		const given = (key: keyof typeof input) => input[key] !== undefined;
		const only = (...allowed: Array<keyof typeof input>) =>
			(Object.keys(input) as Array<keyof typeof input>).every(
				(key) => key === "action" || allowed.includes(key) || !given(key),
			);
		if (input.action === "request") {
			if (
				!input.title ||
				!input.context ||
				!input.source ||
				!only("title", "context", "source", "size")
			)
				ctx.addIssue({ code: "custom", message: REQUEST_USAGE });
			return;
		}
		const valid =
			input.action === "create"
				? given("prefix") && only("prefix")
				: input.action === "show"
					? given("path") && only("path", "size")
					: input.action === "render"
						? given("source") !== given("path") && only("source", "path", "title", "size", "wait")
						: input.action === "inspect"
							? given("toolUseId") &&
								given("toolCallId") &&
								only("toolUseId", "toolCallId", "width", "height", "theme")
							: input.action === "kit_build"
								? only("skip_build")
								: only();
		if (!valid)
			ctx.addIssue({
				code: "custom",
				message:
					"create takes only prefix; show takes path (+ size); render takes source or path (exactly one) (+ title, size, wait); inspect takes toolUseId and toolCallId (+ width, height, theme); kit_build and kit_status take nothing",
			});
	});

// Reject bad markup at executor preflight. The tool body gets raw arguments, not
// parsed.data; there we only recheck the shape. openGenUiRequest validates the
// frozen definition independently, including when called outside the executor.
export const genUiParameters = genUiArguments.superRefine((args, ctx) => {
	if (ctx.issues.length) return;
	const input = args as GenUiInput;
	if (input.action !== "request") return;
	const { title, context, source, size } = input;
	try {
		validateGenUiRequestDefinition({ version: 1, title, context, source, size });
	} catch (error) {
		ctx.addIssue({
			code: "custom",
			message: error instanceof GenUiRequestValidationError ? error.message : REQUEST_USAGE,
		});
	}
});

export type GenUiInput =
	| ({ action: "request" } & Omit<GenUiRequestDefinition, "version">)
	| { action: "create"; prefix: string }
	| { action: "show"; path: string; size?: "sm" | "md" | "lg" }
	| {
			action: "render";
			/** JSX-like markup drawn inline; exactly one of source/path. */
			source?: string;
			/** An app directory written by create: full React, still able to wait. */
			path?: string;
			title?: string;
			size?: "sm" | "md" | "lg";
			wait?: boolean;
	  }
	| {
			action: "inspect";
			toolUseId: string;
			toolCallId: string;
			width?: number;
			height?: number;
			theme?: "light" | "dark";
	  }
	| { action: "kit_status" }
	| { action: "kit_build"; skip_build?: boolean };

export const genUiTool: ToolDefinition = {
	name: GEN_UI_TOOL_NAME,
	description: `Show the user UI in the conversation.

request({title, context, size?, source}) — use this for every new built-in form that asks the user a question. Explain what you need and why in context. Returns a persistent request ID and status, NOT an answer. Continue independent work; the reply arrives later. Use Question to review, resolve or withdraw it. Do not repeat the request. Unavailable to bots, sessions without question permission and outline roots (use Ask there).
- Frozen built-ins only, independent of project kits. No path, wait, styles, links or other actions. Use Stack, Group, Text, Title, uniquely bound TextInput, Textarea, NumberInput, Checkbox, Switch, Slider, Select, MultiSelect or SegmentedControl, and a labelled Button onClick={submit("message")}. Use static string choices in data, defaultValue for Slider and SegmentedControl, defaultChecked for toggles. Keep answers short (2000 characters per string, 16 KiB total).
- Example: <Stack gap="sm"><TextInput bind="note" label="Delivery instructions"/><Button onClick={submit("Save")}>Save</Button></Stack>

render({title, size, source}) — display only. Draws markup inline in the chat while you write it: no build, no click. Use it for cards, tables, comparisons, tabs, accordions, and controls that drive a preview.
- Components: every export of @mantine/core (Stack, Group, Card, Text, Title, Badge, Button, Table, Tabs, Accordion, TextInput, Textarea, NumberInput, Select, Checkbox, Switch, Radio, Slider, SegmentedControl, Progress, Alert…), dotted members such as <Tabs.List>, and plain HTML (div, p, ul, li, table, img, a…). With a project component kit its components replace Mantine; kit_status lists them. A misspelt tag is drawn as a placeholder and the result names the closest real one.
- source is JSX-like DATA, not code. Attributes are string/number/boolean literals, {[…]} / {{…}} literals, JSX ({<Icon />}) or $name. No other variables, no expressions, map(), hooks, imports or onChange: write repeated items out.
- State: bind="name" on a control (TextInput, Select, Slider, Checkbox, Switch, SegmentedControl, Radio.Group, Tabs…) keeps its value under that name, starting from defaultValue / defaultChecked; give every bound control one, or it starts empty. $name reads it anywhere: an attribute (radius={$radius}), a style ({{ borderRadius: $radius }}) or a child ({$radius}px). That is how one control drives the rest of the UI. A control without bind keeps its own value, which nothing else can read; never write a literal value= or checked=, it freezes the control.
- Handlers (onClick and other gesture props only): sendPrompt("text") sends text as the user's next message, with {name} replaced by that state's value at click time; submit("message") sends the message followed by every bound value as "name: value" lines; openLink("https://…") opens a link after the user confirms. Values reach you only through a click on one of these.
- render({source, wait:true}) is legacy only. For new built-in questions use request, never render or a chat submit.
- Put title and size before source: "sm" (240px), "md" (400px, default) or "lg" (580px).
Example: <Stack gap="sm"><Title order={4}>Card corners</Title><Slider bind="radius" defaultValue={12} min={0} max={48} /><Card withBorder radius={$radius}><Text>border-radius: {$radius}px</Text></Card></Stack>
- render({path, wait}) — draw an app written by create instead of markup. Same card, but the call itself is what waits, so an app with real computation (arithmetic, conditions, growing lists, timers) can still answer you as a tool result. show cannot wait; use render({path}) whenever you need the app's answer before going on.

create({prefix}) then show({path, size}) — a full React app, only when markup cannot do it (arithmetic or conditions on values, lists that grow, timers, live data). create writes ${GEN_UI_DIRECTORY}/<prefix>-<id>/App.tsx. Edit it with the normal file tools: default-export a component; import react, @mantine/core, @mantine/hooks and relative files, or "kit" when the project has a kit; no other packages. Then show the directory: the app is built and runs inside the chat (only the latest one starts by itself; older ones wait for a click). To reach you, call globalThis.genUI.sendPrompt(text), genUI.submit(values, message?) or genUI.openLink(url) from a click handler; the user confirms each before it is sent.

kit_status() — optional: the project kit's components with props and examples, or how to author one. kit_build() — builds the project kit from ${GEN_UI_DIRECTORY}/kit/kit.json with the project's own Vite once the user confirms in the chat. The confirmation is requested for you; never ask for it repeatedly. A bundle you build yourself is never used.

inspect({toolUseId, toolCallId, width?, height?, theme?}) — check a completed render/show using the IDs in its result. Returns a screenshot and diagnostics; defaults to 960×640, dark. This replays current source and kit offline, not the user's live screen or form values. External resources and UI actions are disabled; resource warnings do not mean the app is broken. Requires a server-local workspace, execution permission and sandbox-enabled Chrome. Use it to check important UI and fix runtime errors.

Never put secrets in UI.`,
	parameters: genUiParameters,
	executionRouting: {
		kind: "single",
		resolve(input, config) {
			const workspace = config.workspaceContext;
			const cwd = workspace?.cwd ?? config.cwd;
			const paths = targetPathSemantics(workspace?.pathFlavor ?? "posix");
			return {
				key: "primary",
				operation: isGenUiReadAction(input.action) ? "read" : "write",
				deviceId: workspace?.deviceId ?? config.defaultDeviceId ?? "local",
				workdir: cwd,
				path:
					(input.action === "show" || input.action === "render") && typeof input.path === "string"
						? input.path
						: paths.resolve(workspace?.git?.rootPath ?? cwd, GEN_UI_DIRECTORY),
			};
		},
	},
	formatValidationError: (error, input) =>
		(input as { action?: unknown } | null)?.action === "request"
			? (error.issues.find((issue) => issue.code === "custom")?.message ?? REQUEST_USAGE)
			: "Use {action:'request',title,context,size,source} to ask a question, {action:'render',title,size,source} to display UI, {action:'render',path,size,wait} for an app, {action:'inspect',toolUseId,toolCallId,width,height,theme}, {action:'kit_status'}, {action:'kit_build'}, {action:'create',prefix:'safe-name'} or {action:'show',path:'directory-or-App.tsx',size}.",
	async execute(args, ctx) {
		try {
			const parsed = genUiArguments.safeParse(args);
			if (!parsed.success) {
				return {
					output: genUiTool.formatValidationError?.(parsed.error, args) ?? "Invalid UI input",
					isError: true,
				};
			}
			const { executeGenUiTool } = await import("@server/services/gen-ui/runtime");
			return await executeGenUiTool(parsed.data as GenUiInput, ctx);
		} catch (error) {
			// A database error may include the statement's parameters (the frozen source).
			if (args.action === "request") {
				if (error instanceof GenUiRequestValidationError)
					return { output: error.message, isError: true };
				return {
					output:
						"Could not confirm this request. Check Question before retrying. Requires an authorized session with question permission. In an outline session use Ask.",
					isError: true,
				};
			}
			return {
				output: error instanceof Error ? error.message.slice(0, 600) : "UI request failed",
				isError: true,
			};
		}
	},
};
