import { expect, jest, test } from "bun:test";
import { eventBus, type NarraForkEvent } from "@server/lib/event-bus";
import { createGenUiRoutes } from "@server/routes/gen-ui";
import { withFileWrite } from "@server/services/file-write-queue";
import { projectPublicNarratorEvent } from "@server/services/public-narrator-share-gen-ui";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import { registerCanvasPreview } from "./preview-updates";

const file: GenUiFileReference = {
	version: 1,
	canvasId: "artifact",
	toolUseId: "show",
	toolCallId: "call",
	deviceId: "local",
	workspaceKey: "worktree-1",
	cwd: "/repo",
	directory: "/repo/.narrafork/gen_ui/demo",
	entry: "App.tsx",
	title: "Demo",
};

const write = (
	canonicalPath: string,
	deviceId = "local",
	pathFlavor: "posix" | "windows" = "posix",
) => withFileWrite({ canonicalPath, deviceId, pathFlavor }, () => "ok");

async function captureHints(body: () => Promise<void>) {
	const messages: unknown[] = [];
	function listen(event: NarraForkEvent) {
		if (event.type !== "narrator:ws_broadcast" || event.message.type !== "canvas_changed") return;
		messages.push(event.message);
	}
	eventBus.on("narrator:ws_broadcast", listen);
	jest.useFakeTimers();
	try {
		await body();
		jest.advanceTimersByTime(1000);
		return messages;
	} finally {
		jest.useRealTimers();
		eventBus.off("narrator:ws_broadcast", listen);
	}
}

test("only authorized viewers of a physical canvas get coalesced, path-free edit hints, including 304 and legacy COW", async () => {
	const hash = "a".repeat(64);
	let deniedReads = 0;
	const app = createGenUiRoutes({
		authorize: async (_, id) => (id === "denied" && ++deniedReads === 2 ? "other" : "reader"),
		tool: async (narratorId, toolUseId, id) => ({
			id,
			narratorId,
			toolUseId,
			toolName: "GenUI",
			status: "success",
			executionOriginToolCallId: file.toolCallId,
			outputJson: { _metadata: { genUi: id === "cow" ? { ...file, canvasId: undefined } : file } },
		}),
		preview: async () => ({
			directory: file.directory,
			entry: file.entry,
			files: [],
			js: "",
			css: "",
			sourceHash: hash,
		}),
	});
	const read = (id: string, call = "call", headers?: HeadersInit) =>
		app.request(`/${id}/gen-ui/preview/show?toolCallId=${call}`, { headers });
	expect((await read("parent")).status).toBe(200);
	expect((await read("child", "other-call", { "if-none-match": `"${hash}"` })).status).toBe(304);
	expect((await read("sibling", "cow")).status).toBe(200);
	expect((await read("denied")).status).toBe(403);
	registerCanvasPreview("other-worktree", { ...file, directory: `/other${file.directory}` });
	registerCanvasPreview("other-device", { ...file, deviceId: "remote" });
	registerCanvasPreview("other-app", { ...file, directory: `${file.directory}-extra` });
	const messages = await captureHints(async () => {
		await write(`${file.directory}/App.tsx`);
		await write(`${file.directory}/parts/input.tsx`);
		await write("/repo/src/other.ts");
	});
	expect(messages).toEqual([
		{ type: "canvas_changed", narratorId: "parent", canvasId: "artifact" },
		{ type: "canvas_changed", narratorId: "child", canvasId: "artifact" },
		{ type: "canvas_changed", narratorId: "sibling", toolCallId: "cow" },
	]);
	for (const type of ["canvas_changed", "canvas_request_changed"]) {
		expect(projectPublicNarratorEvent("parent", { type, canvasId: "artifact" })).toBeNull();
	}
});

test("newly authorized locations replace stale routes and match kit changes using the target path flavor", async () => {
	const deviceId = "windows-device";
	const directory = "C:\\project\\.narrafork\\gen_ui\\demo";
	registerCanvasPreview("moved", { ...file, deviceId, directory: `D:${directory.slice(2)}` });
	const messages = await captureHints(async () => {
		await write("D:\\project\\.narrafork\\gen_ui\\demo\\App.tsx", deviceId, "windows");
		registerCanvasPreview("moved", { ...file, deviceId, directory });
		await write("D:\\project\\.narrafork\\gen_ui\\demo\\App.tsx", deviceId, "windows");
		jest.advanceTimersByTime(1000);
		await write("c:\\PROJECT\\.narrafork\\gen_ui\\kit\\kit.json", deviceId, "windows");
	});
	expect(messages).toEqual([{ type: "canvas_changed", narratorId: "moved", canvasId: "artifact" }]);
});
