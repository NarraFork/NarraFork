#!/usr/bin/env bun
/**
 * A stand-in for `open-computer-use mcp` used by the ComputerUse session tests.
 *
 * Tools echo `process.pid` so tests can tell whether calls reused one process. `hang`
 * never answers (timeout path), `keep_acting` never answers, goes on "acting" (one logged `tick`
 * every 20 ms) and ignores SIGTERM and a closed stdin, `crash` exits with code 3 after writing to stderr, and
 * every call of a tool is counted in a file named by FAKE_OCU_CALL_LOG, so a test can
 * prove an action was not retried.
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
	{ description: "App state", inputSchema: { app: z.string() } },
	async ({ app }) => {
		logCall("get_app_state");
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
		return {
			content: [
				{ type: "text", text: `pid=${process.pid} clicked ${app}#${element_index ?? "?"}` },
			],
		};
	},
);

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
