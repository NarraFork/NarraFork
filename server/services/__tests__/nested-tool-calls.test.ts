import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod/v4";
import { cleanDb, getFileTestDb } from "../../../tests/setup";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
} from "../../db/schema";
import type { AgentConfig, ToolContext } from "../../lib/agent/types";
import { decodeRelationalToolOutputs, toolCallRowQueryOptions } from "../tool-call-output";

const { db, sqlite, dispose } = getFileTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { executeTool } = await import("../../lib/agent/tool-executor");
const { handlePermission } = await import("../narrator-permission");
await import("../narrator-service");
const { narratorPersistence: persistence } = await import("../narrator-persistence");
const { nestedCallHooks } = await import("../nested-tool-calls");
const { createFileChangeExecutionSegmentsService } =
	await import("../file-change-execution-segments");
const segments = createFileChangeExecutionSegmentsService(db);
const { toolRegistry } = await import("../../lib/agent/tool-registry");
const { scheduleUpdate, beginQuiescingTools, resetUpdateCoordinationForTests } =
	await import("../update-coordinator");
const originals = [toolRegistry.get("Script"), toolRegistry.get("Read")];
let readCount = 0;
let settled: string[] = [];
let action: (ctx: ToolContext) => Promise<{ output: string; isError?: boolean }>;
const longText = `start ${"x".repeat(20_000)}`;
const binding = { toolCallId: "parent-row", attempt: 1 };
const content = [{ type: "tool_use", id: "script", name: "Script", input: {} }];

function config(): AgentConfig {
	return {
		narratorId: "n",
		conversationId: "c",
		provider: "test",
		model: "test",
		cwd: process.cwd(),
		signal: new AbortController().signal,
		requireToolCallBinding: true,
		permissionHandler: (name, input, id, options) =>
			handlePermission(
				"n",
				options?.signal ?? new AbortController().signal,
				name,
				input,
				id,
				process.cwd(),
				"en",
				undefined,
				options,
			),
		...nestedCallHooks("n", (toolName) => settled.push(toolName)),
		onToolExecutionStarting: (id, receipt, time) =>
			persistence.claimToolCallExecution("n", id, receipt, time),
		onExecutionTargetResolved: async () => {},
		onExecutionPlanResolved: async () => {},
	};
}
async function run(cfg = config()) {
	return executeTool({ name: "Script", toolUseId: "script", input: {} }, cfg, {
		toolCallBinding: binding,
	});
}
async function callRead(ctx: ToolContext, signal = ctx.signal) {
	if (!ctx.callTool) throw new Error("no way to call tools");
	const { result } = await ctx.callTool("Read", { file_path: "/test" }, signal);
	return { output: result.output, isError: result.isError };
}
async function childRow() {
	return decodeRelationalToolOutputs(
		await db.query.narratorToolCalls.findFirst({
			...toolCallRowQueryOptions(),
			where: eq(narratorToolCalls.toolName, "Read"),
		}),
	);
}
beforeEach(async () => {
	cleanDb(sqlite);
	readCount = 0;
	settled = [];
	const now = new Date().toISOString();
	await db
		.insert(narrators)
		.values({ id: "n", permissionMode: "bypassPermissions", createdAt: now, updatedAt: now });
	await db
		.insert(narratorMessages)
		.values({ id: "m", narratorId: "n", role: "assistant", contentJson: content, createdAt: now });
	await db
		.insert(narratorMessageRefs)
		.values({ id: "ref", narratorId: "n", messageId: "m", seq: 1 });
	const parentSegment = await segments.create({
		narratorId: "n",
		sourceToolCallId: binding.toolCallId,
		sourceExecutionAttempt: binding.attempt,
	});
	await db.insert(narratorToolCalls).values({
		id: binding.toolCallId,
		executionSegmentId: parentSegment.id,
		narratorId: "n",
		messageId: "m",
		toolUseId: "script",
		toolName: "Script",
		inputJson: {},
		status: "initializing",
		executionAttempt: 1,
		executionIdentityVersion: 1,
		createdAt: now,
	});
	toolRegistry.register({
		name: "Script",
		description: "test",
		parameters: z.object({}),
		execute: async (_, ctx) => action(ctx),
	});
	toolRegistry.register({
		name: "Read",
		description: "test",
		parameters: z.object({ file_path: z.string() }),
		execute: async (input, ctx) => {
			readCount++;
			expect(input).toEqual({ file_path: "/test" });
			expect(ctx.callTool).toBeUndefined();
			expect(ctx.fromScript).toBe(true);
			expect(ctx.toolCallBinding?.toolCallId).not.toBe(binding.toolCallId);
			return { output: longText, scriptValue: "for the script", metadata: { complete: true } };
		},
	});
	action = (ctx) => callRead(ctx);
});
afterAll(() => {
	toolRegistry.unregister("Script");
	toolRegistry.unregister("Read");
	for (const tool of originals) if (tool) toolRegistry.register(tool);
	mock.module("../../db", () => realDb);
	mock.restore();
	dispose();
});

test("the wait for permission is the script's to time, and only that", async () => {
	const seen: string[] = [];
	action = async (ctx) => {
		await ctx.callTool?.("Read", { file_path: "/test" }, ctx.signal, async (ask) => {
			seen.push(`asked, read ${readCount}`);
			const decision = await ask();
			seen.push(`answered, read ${readCount}`);
			return decision;
		});
		return { output: "done" };
	};
	await run();
	expect(seen).toEqual(["asked, read 0", "answered, read 0"]);
	expect(readCount).toBe(1);
});

test("a script's call has its own row under the script and is not in the message", async () => {
	let value: unknown;
	action = async (ctx) => {
		const outcome = await ctx.callTool?.("Read", { file_path: "/test" }, ctx.signal);
		value = outcome?.raw?.scriptValue;
		return { output: "done" };
	};
	const result = await run();
	expect(result.output).toBe("done");
	expect(value).toBe("for the script");
	expect(settled).toEqual(["Read"]);
	expect(result.isError).not.toBe(true);
	expect(readCount).toBe(1);
	const child = await childRow();
	expect(child?.messageId).toBe("m");
	expect(child?.executionOriginToolCallId).toBeNull();
	expect(child?.isInternal).toBe(true);
	expect(child?.inputJson).toEqual({ file_path: "/test" });
	expect(child?.status).toBe("success");
	const stored = child?.outputJson as { _text: string; _metadata: unknown };
	expect(stored._metadata).toMatchObject({ complete: true });
	expect(stored._text).toStartWith("start xxx");
	expect(stored._text.length).toBeLessThan(17_000);
	const listed = await persistence.listNestedCalls("n", binding.toolCallId);
	expect(listed).toMatchObject({
		truncated: false,
		calls: [{ toolName: "Read", status: "success", inputPreview: '{"file_path":"/test"}' }],
	});
	const message = await db.query.narratorMessages.findFirst({
		where: eq(narratorMessages.id, "m"),
	});
	expect(message?.contentJson).toEqual(content);
});

test("an open page is told of a call when it is made, runs, prints and ends", async () => {
	const ws = await import("../../websocket/narrator-ws");
	const broadcast = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});
	try {
		const read = toolRegistry.get("Read");
		if (!read) throw new Error("no Read");
		toolRegistry.register({
			...read,
			execute: async (_, ctx) => {
				ctx.emitOutput?.("half");
				return { output: longText };
			},
		});
		await run();
		const frames = broadcast.mock.calls
			.map(([, frame]) => frame)
			.filter((frame) => frame.type === "script_call");
		const child = await childRow();
		for (const frame of frames)
			expect(frame).toMatchObject({
				scriptToolCallId: binding.toolCallId,
				scriptToolUseId: "script",
				call: { id: child?.id, toolUseId: child?.toolUseId },
			});
		expect(frames.map(({ call }) => call.status ?? call._streamingOutput)).toEqual([
			"initializing",
			"running",
			"half",
			"success",
		]);
		expect(frames[0].call).toMatchObject({
			toolName: "Read",
			inputJson: { file_path: "/test" },
			createdAt: child?.createdAt,
		});
		expect(frames[3].call).toMatchObject({ _streamingOutput: null });
		expect(JSON.stringify(frames[3]).length).toBeLessThan(5000);
	} finally {
		broadcast.mockRestore();
	}
});

test("another attempt than the running one cannot make calls", async () => {
	await expect(
		persistence.createNestedCall(
			"n",
			{ toolUseId: "script", binding: { ...binding, attempt: 2 } },
			"Read",
			{},
		),
	).rejects.toThrow();
	expect(await childRow()).toBeUndefined();
});

test("a denied call is recorded as failed and does not run", async () => {
	const cfg = config();
	const permissions: string[] = [];
	const authorize = cfg.permissionHandler;
	cfg.permissionHandler = async (name, input, id, options) => {
		permissions.push(name);
		if (name === "Read") {
			expect(options?.toolCallBinding?.toolCallId).not.toBe(binding.toolCallId);
			return { behavior: "deny", message: "read denied" };
		}
		return authorize(name, input, id, options);
	};
	expect((await run(cfg)).isError).toBe(true);
	expect(permissions).toEqual(["Script", "Read"]);
	expect(readCount).toBe(0);
	expect((await childRow())?.status).toBe("fail");
});

test("a call made after the script ended does not run", async () => {
	action = async (ctx) => {
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		return callRead(ctx, controller.signal);
	};
	expect((await run()).isError).toBe(true);
	expect(readCount).toBe(0);
	expect(await childRow()).toBeUndefined();
});

test("a script cannot call a tool the session's filter hides", async () => {
	const cfg = config();
	cfg.toolFilter = (tool) => tool.name !== "Read";
	expect((await run(cfg)).isError).toBe(true);
	expect(readCount).toBe(0);
	expect(await childRow()).toBeUndefined();
});

test("a call is refused at once, not queued, while an update closes the gate", async () => {
	action = async (ctx) => {
		scheduleUpdate("test");
		beginQuiescingTools();
		return callRead(ctx);
	};
	try {
		const result = await run();
		expect(result.isError).toBe(true);
		expect(result.output).toContain("about to restart");
		expect(readCount).toBe(0);
		expect((await childRow())?.status).toBe("fail");
	} finally {
		resetUpdateCoordinationForTests();
	}
}, 2000);

test("a call cancelled while it was being approved does not run", async () => {
	const cfg = config();
	const controller = new AbortController();
	cfg.signal = controller.signal;
	const authorize = cfg.permissionHandler;
	cfg.permissionHandler = async (name, input, id, options) => {
		const result = await authorize(name, input, id, options);
		if (name === "Read") controller.abort(new Error("cancelled during permission"));
		return result;
	};
	expect((await run(cfg)).isError).toBe(true);
	expect(readCount).toBe(0);
	expect((await childRow())?.status).toBe("fail");
});

test("without a way to record calls there is no way to make them", async () => {
	const cfg = config();
	cfg.onNestedCallCompleted = undefined;
	action = async (ctx) => {
		expect(ctx.callTool).toBeUndefined();
		return { output: "ok" };
	};
	await run(cfg);
	expect(await childRow()).toBeUndefined();
});

test("the tool filter of the session refuses the script itself", async () => {
	const cfg = config();
	cfg.toolFilter = (tool) => tool.name !== "Script";
	expect(await run(cfg)).toMatchObject({ isError: true, output: expect.stringContaining("off") });
	expect(await childRow()).toBeUndefined();
});
