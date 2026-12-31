import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import {
	fileChangeExecutionSegments,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	projects,
} from "../../db/schema";
import { generateId } from "../../lib/id";
import { logger } from "../../lib/logger";
import { withRuntimePolicyTrait } from "../../lib/runtime-policy-trait";
import { ensureCommunicationNodeTx } from "../narrator-communication/store";
import * as replyContext from "../narrator-reply-context";
import { narratorService } from "../narrator-service";
import * as alias from "../subagent-alias";

// Real creation and worker reads use only the file-backed tests/preload.ts database.
let parentId: string;
let restore: Array<() => void> = [];
const projectIds: string[] = [];
let warnings: Array<Record<string, unknown>> = [];

beforeEach(async () => {
	parentId = generateId();
	warnings = [];
	const now = new Date().toISOString();
	await db.insert(narrators).values({
		id: parentId,
		type: "primary",
		variant: "primary",
		cwd: process.env.HOME,
		permissionMode: "bypassPermissions",
		createdAt: now,
		updatedAt: now,
	});
	ensureCommunicationNodeTx(db, parentId, null);
	const warn = logger.warn.bind(logger);
	const spy = spyOn(logger, "warn").mockImplementation((message, ...details) => {
		if (message === "State changed between read and write")
			warnings.push(details[0] as Record<string, unknown>);
		else warn(message, ...details);
	});
	restore = [() => spy.mockRestore()];
});
afterEach(async () => {
	for (const undo of restore.reverse()) undo();
	for (const child of children()) await db.delete(narrators).where(eq(narrators.id, child.id));
	for (const table of [
		narratorToolCalls,
		fileChangeExecutionSegments,
		narratorMessageRefs,
		narratorMessages,
	])
		await db.delete(table).where(eq(table.narratorId, parentId));
	await db.delete(narrators).where(eq(narrators.id, parentId));
	for (const id of projectIds.splice(0)) await db.delete(projects).where(eq(projects.id, id));
});

const children = () =>
	db.select().from(narrators).where(eq(narrators.parentNarratorId, parentId)).all();
const setParent = (values: Partial<typeof narrators.$inferInsert>) =>
	db.update(narrators).set(values).where(eq(narrators.id, parentId)).run();

/** Runs `change` after the parent was read and before the insert transaction, on each attempt. */
function duringCreation(change: (attempt: number) => void) {
	const real = replyContext.ensureReplyContext;
	let attempt = 0;
	const spy = spyOn(replyContext, "ensureReplyContext").mockImplementation((...args) => {
		change(++attempt);
		return real(...args);
	});
	restore.push(() => spy.mockRestore());
	return () => attempt;
}
async function newProject() {
	const id = generateId();
	const now = new Date().toISOString();
	await db.insert(projects).values({
		id,
		name: "Subagent project",
		gitPath: process.env.HOME as string,
		createdAt: now,
		updatedAt: now,
	});
	// After the narrators that point at it.
	projectIds.push(id);
	return id;
}
const create = ({ originToolCallId, title }: { originToolCallId?: string; title?: string } = {}) =>
	narratorService.createSubagent({
		parentNarratorId: parentId,
		subagentType: "general",
		title,
		...(originToolCallId ? { originToolCallId } : { subagentOriginKind: "standalone" as const }),
		cwd: process.env.HOME as string,
	});

describe("subagent creation while its parent changes", () => {
	test("the child takes what the parent has at the insert, without another attempt", async () => {
		const attempts = duringCreation(() =>
			setParent({ permissionMode: "readOnly", reasoningEffort: "high", codeModeOverride: "on" }),
		);
		const child = await create();
		expect(attempts()).toBe(1);
		expect(child).toMatchObject({ permissionMode: "readOnly", codeModeOverride: "on" });
		expect(children().map((row) => row.id)).toEqual([child.id]);
		expect(warnings).toEqual([]);
	});

	test("a parent that may no longer delegate refuses at the insert", async () => {
		const attempts = duringCreation(() =>
			setParent({ traits: withRuntimePolicyTrait([], { version: 1, deny: ["spawnAgent"] }) }),
		);
		await expect(create()).rejects.toThrow("does not allow spawning agents");
		expect(attempts()).toBe(1);
		expect(children()).toEqual([]);
	});

	test("a project that stops allowing agents refuses at the insert too", async () => {
		const projectId = await newProject();
		setParent({ contextProjectId: projectId });
		duringCreation(() => {
			db.update(projects)
				.set({ traits: withRuntimePolicyTrait([], { version: 1, deny: ["spawnAgent"] }) })
				.where(eq(projects.id, projectId))
				.run();
		});
		await expect(create()).rejects.toThrow("does not allow spawning agents");
		expect(children()).toEqual([]);
	});

	test("a parent deleted meanwhile gets no child", async () => {
		duringCreation(() => setParent({ deletedAt: new Date().toISOString() }));
		await expect(create()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(children()).toEqual([]);
	});

	test("refilling the parent's cached workspace is not a change", async () => {
		const cached = (contextProjectId?: string) => ({
			revision: 0,
			deviceId: "local",
			cwd: process.env.HOME as string,
			pathFlavor: "posix" as const,
			contextKey: "same-directory",
			contextProjectId,
			capabilities: { switchDirectory: true },
		});
		const attempts = duringCreation((attempt) =>
			setParent({ workspaceContext: cached(attempt % 2 ? "derived-project" : undefined) }),
		);
		const child = await create();
		expect(attempts()).toBe(1);
		expect(warnings).toEqual([]);
		expect(children().map((row) => row.id)).toEqual([child.id]);
	});

	test("a switched project is read again, and the child joins the new one", async () => {
		const projectId = await newProject();
		const attempts = duringCreation((attempt) => {
			if (attempt === 1) setParent({ contextProjectId: projectId });
		});
		expect((await create()).contextProjectId).toBe(projectId);
		expect(attempts()).toBe(2);
		expect(warnings).toEqual([
			{
				operation: "narrator.createSubagent",
				parentNarratorId: parentId,
				originToolCallId: null,
				fields: ["contextProjectId"],
				attempt: 1,
				retry: true,
			},
		]);
	});

	test("a caller that names no device gets the one the parent switched to", async () => {
		const attempts = duringCreation((attempt) => {
			if (attempt === 1) setParent({ defaultDeviceId: "remote-box", workspaceRevision: 1 });
		});
		expect((await create()).defaultDeviceId).toBe("remote-box");
		expect(attempts()).toBe(2);
		expect(warnings).toMatchObject([{ fields: ["defaultDeviceId"] }]);
	});

	async function executingAgent() {
		const now = new Date().toISOString();
		const callId = generateId();
		await db.insert(narratorMessages).values({
			id: `message-${callId}`,
			narratorId: parentId,
			role: "assistant",
			contentJson: [],
			createdAt: now,
		});
		await db
			.insert(narratorMessageRefs)
			.values({ id: generateId(), narratorId: parentId, messageId: `message-${callId}`, seq: 1 });
		await db.insert(fileChangeExecutionSegments).values({
			id: `segment-${callId}`,
			narratorId: parentId,
			sourceToolCallId: callId,
			sourceExecutionAttempt: 1,
			createdAt: now,
		});
		await db.insert(narratorToolCalls).values({
			id: callId,
			messageId: `message-${callId}`,
			narratorId: parentId,
			toolUseId: `use-${callId}`,
			toolName: "Agent",
			inputJson: {},
			status: "running",
			executionStartedAt: now,
			executionAttempt: 1,
			executionIdentityVersion: 1,
			executionSegmentId: `segment-${callId}`,
			createdAt: now,
		});
		return callId;
	}

	test("a local Agent keeps its admitted directory when the parent switches directory and device", async () => {
		const { agentTool } = await import("../../lib/agent/tools/task");
		const callId = await executingAgent();
		const attempts = duringCreation((attempt) => {
			if (attempt === 1)
				setParent({ cwd: "/moved", defaultDeviceId: "remote-box", workspaceRevision: 1 });
		});
		// Exercise the real tool, runner and insert, but do not start a model run.
		const insert = narratorService.createSubagent.bind(narratorService);
		const spy = spyOn(narratorService, "createSubagent").mockImplementation(async (input) => {
			await insert(input);
			throw new Error("stop after insert");
		});
		restore.push(() => spy.mockRestore());
		const cwd = process.env.HOME as string;
		const result = await agentTool.execute(
			{ title: "Check storage", task: "Look here" },
			{
				narratorId: parentId,
				cwd,
				currentToolUseId: `use-${callId}`,
				toolCallBinding: { toolCallId: callId, attempt: 1 },
				signal: new AbortController().signal,
				locale: "en",
				updateExecutionLease: {
					kind: "ordinary",
					setNarratorId() {},
					transfer: () => true,
					release() {},
				},
				requestPermission: async () => ({ behavior: "allow" }),
			},
		);
		expect(result.output).toContain("stop after insert");
		expect(attempts()).toBe(1);
		expect(children().map((row) => [row.defaultDeviceId, row.cwd])).toEqual([["local", cwd]]);
	});

	test("a call that stopped meanwhile creates nothing", async () => {
		const callId = await executingAgent();
		duringCreation(() => {
			db.update(narratorToolCalls)
				.set({ status: "fail" })
				.where(eq(narratorToolCalls.id, callId))
				.run();
		});
		await expect(create({ originToolCallId: callId })).rejects.toThrow("executing Agent row");
		expect(children()).toEqual([]);
		expect(warnings).toMatchObject([{ originToolCallId: callId, fields: ["status"] }]);
	});

	test("a parent that never settles fails after a few attempts and says what changed", async () => {
		const attempts = duringCreation((attempt) => setParent({ defaultDeviceId: `box-${attempt}` }));
		await expect(create()).rejects.toMatchObject({
			code: "RUNTIME_READ_CONFLICT",
			message: "Runtime state changed while reading (defaultDeviceId)",
			fields: ["defaultDeviceId"],
		});
		expect(attempts()).toBe(4);
		expect(children()).toEqual([]);
		expect(warnings.map((entry) => entry.retry)).toEqual([true, true, true, false]);
	});

	test("a sibling that takes the name while it is registered moves this one to the next", async () => {
		const first = await create({ title: "Same title" });
		let reads = 0;
		alias.setSubagentAliasPersistenceAdapterForTests({
			getExistingAlias: async () => undefined,
			getTakenAliases: async () => {
				if (++reads > 1) return new Set(["same-title"]);
				await create({ title: "Same title" });
				return new Set();
			},
			persistAlias: alias.persistSubagentAlias,
		});
		restore.push(() => alias.setSubagentAliasPersistenceAdapterForTests());
		const named = await alias.registerAndPersistSubagentAlias(parentId, first.id, "Same title");
		expect(named.alias).toBe("same-title-2");
		expect(reads).toBe(2);
		expect(warnings).toMatchObject([
			{ operation: "subagent.registerAlias", subagentId: first.id, fields: ["aliasTaken"] },
		]);
	});
});
