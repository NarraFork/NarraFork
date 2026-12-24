#!/usr/bin/env bun
/**
 * A stand-in for `open-computer-use mcp` used by the ComputerUse session tests.
 *
 * Tools echo `process.pid` so tests can tell whether calls reused one process. `hang`
 * never answers (timeout path), `keep_acting` never answers, goes on "acting" (one logged `tick`
 * every 20 ms) and ignores SIGTERM and a closed stdin, `crash` exits with code 3 after writing to stderr, and
 * every call of a tool is counted in a file named by FAKE_OCU_CALL_LOG, so a test can
 * prove an action was not retried.
 *
 * `press_key` follows the Windows program: only an app this process has read, no combination
 * without real keys, no real keys without their environment flag, and no app that is not in front.
 *
 * The app "Form" has numbered elements, and every action on it answers with the new tree, as the
 * real program does: "Add" puts a line above the others, "Remove" takes "Send" away.
 */
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

if (process.argv[2] !== "mcp") {
	process.stderr.write(
		`fake-ocu: expected "mcp" argument, got ${process.argv.slice(2).join(" ")}\n`,
	);
	process.exit(2);
}

/** 1×1 transparent PNG. */
const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Apps this process has read, as the real program remembers them. */
const seenApps = new Set<string>();
const REAL_INPUT = process.env.OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS === "1";

function fail(text: string) {
	return { content: [{ type: "text" as const, text }], isError: true };
}

const form = ["window Form", "button Add", "button Remove", "edit Name", "button Send", "slider"];
const FORM_NAMES = new Set(["Form", "Form title"]);
let typed = "";

function formState() {
	const tree = form.map((element, i) => {
		const value = element === "edit Name" && typed ? ` Value: ${typed}` : "";
		return `${i === 0 ? "\t" : "\t\t"}${i} ${element}${value} Frame: {x: 0, y: ${i}, width: 9, height: 9}`;
	});
	return {
		content: [
			{ type: "text" as const, text: ["App=form (pid 1)", ...tree].join("\n") },
			{ type: "image" as const, data: PNG_1X1, mimeType: "image/png" },
		],
	};
}

function logCall(name: string): void {
	const file = process.env.FAKE_OCU_CALL_LOG;
	if (file) appendFileSync(file, `${name}\n`);
}

const server = new McpServer({ name: "fake-ocu", version: "0.0.0" });

server.registerTool("list_apps", { description: "List apps" }, async () => {
	logCall("list_apps");
	return {
		content: [
			{
				type: "text",
				text: `pid=${process.pid} visual_cursor=${process.env.OPEN_COMPUTER_USE_VISUAL_CURSOR}`,
			},
		],
	};
});

server.registerTool(
	"get_app_state",
	{
		description: "App state",
		inputSchema: {
			app: z.string(),
			window_id: z.number().optional(),
			include_screenshot: z.boolean().optional(),
			max_tree_nodes: z.number().optional(),
		},
	},
	async ({ app, window_id }) => {
		logCall(window_id === undefined ? "get_app_state" : `get_app_state@${window_id}`);
		if (app === "Closing" && seenApps.has(app) && !REAL_INPUT) return fail("windowNotFound");
		seenApps.add(app);
		if (FORM_NAMES.has(app)) return formState();
		return {
			content: [
				{ type: "text", text: `pid=${process.pid} app=${app}\n[0] button "OK"` },
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			],
		};
	},
);

server.registerTool(
	"click",
	{
		description: "Click",
		inputSchema: { app: z.string(), element_index: z.string().optional() },
	},
	async ({ app, element_index }) => {
		logCall("click");
		await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_OCU_CLICK_MS ?? 0)));
		if (FORM_NAMES.has(app)) {
			const element = form[Number(element_index)];
			logCall(`clicked ${element}`);
			if (element === "button Add") form.splice(1, 0, "text Added");
			if (element === "button Remove") form.splice(form.indexOf("button Send"), 1);
			if (element === "slider") return fail("the slider cannot be clicked");
			return formState();
		}
		return {
			content: [
				{ type: "text", text: `pid=${process.pid} clicked ${app}#${element_index ?? "?"}` },
			],
		};
	},
);

server.registerTool(
	"set_value",
	{
		description: "Set value",
		inputSchema: { app: z.string(), element_index: z.string(), value: z.string() },
	},
	async ({ element_index, value }) => {
		logCall(`set ${form[Number(element_index)]}`);
		typed = value;
		return formState();
	},
);

server.registerTool(
	"press_key",
	{
		description: "Press key",
		inputSchema: { app: z.string(), key: z.string(), key_method: z.string().optional() },
	},
	async ({ app, key, key_method }) => {
		logCall(`press_key:${key}`);
		if (!seenApps.has(app)) return fail(`No app state is available for ${app}.`);
		if (key_method === "global") {
			if (!REAL_INPUT) return fail("key_method global requires the environment flag");
			if (app === "Behind") return fail("Global input refused: target window is not foreground.");
			await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_OCU_KEY_MS ?? 0)));
			logCall(`released:${key}`);
		} else if (key.includes("+")) return fail("Window messages cannot carry modifier keys");
		return { content: [{ type: "text", text: `pid=${process.pid} pressed ${key} in ${app}` }] };
	},
);

server.registerTool("env", { description: "Flags this process was started with" }, async () => ({
	content: [
		{
			type: "text",
			text: `real_input=${REAL_INPUT} focus=${process.env.OPEN_COMPUTER_USE_WINDOWS_ALLOW_FOCUS_ACTIONS ?? ""}`,
		},
	],
}));

server.registerTool("hang", { description: "Never answers" }, async () => {
	logCall("hang");
	await new Promise(() => undefined);
	return { content: [] };
});

server.registerTool("keep_acting", { description: "Acts until killed" }, async () => {
	logCall("keep_acting");
	process.on("SIGTERM", () => undefined);
	setInterval(() => logCall("tick"), 20);
	await new Promise(() => undefined);
	return { content: [] };
});

server.registerTool("crash", { description: "Exits with code 3" }, async () => {
	logCall("crash");
	process.stderr.write("fake-ocu: about to crash on purpose\n");
	setTimeout(() => process.exit(3), 10);
	await new Promise(() => undefined);
	return { content: [] };
});

await server.connect(new StdioServerTransport());
