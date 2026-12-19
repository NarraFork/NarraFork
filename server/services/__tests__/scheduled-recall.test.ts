import { afterAll, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { historyStrings, modelInputText, rowsAsHistory } from "../../../tests/fixtures/model-input";
import { testEnvironment } from "../../../tests/preload";
import { insertToolCalls } from "../../../tests/tool-output";
import { db, sqlite } from "../../db";
import {
	aclGrants,
	narratorMessageRefs,
	narratorPublicShares,
	narrators,
	narratorToolCalls,
	scheduledTasks,
	users,
} from "../../db/schema";
import { type ProviderAdapter, registerExternalProviderResolver } from "../../lib/agent/provider";
import { registerCoreTools } from "../../lib/agent/tools/index";
import { recallTool } from "../../lib/agent/tools/recall";
import type { ToolContext } from "../../lib/agent/types";
import { settings } from "../../lib/settings";
import { decodeRelationalToolOutputs, toolCallRowQueryOptions } from "../tool-call-output";

// Match the service initialization order of the runtime host.
await import("../narrator-service");
const { scheduledTaskService } = await import("../scheduled-task-service");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { customSubagentService } = await import("../custom-subagent-service");
const runService = await import("../agent-runtime/run");
registerCoreTools();

afterAll(async () => {
	await closePrefixSnapshotStore();
	(await import("../narrator-block-sync")).stopBlockSyncSweep();
});

const stamp = "2026-01-02T12:00:00.000Z";
const title = "Rétro 进展 %_";
const creator = "scheduled-recall-owner";
const other = "scheduled-recall-other";
const source = "scheduled-recall-source-b";
const tied = "scheduled-recall-source-a";
const hidden = "scheduled-recall-source-z";
const body = "Original 进展 document with complete source text";

async function setup() {
	await db
		.insert(users)
		.values(
			[creator, other].map((id) => ({ id, username: id, passwordHash: "test", createdAt: stamp })),
		);
	await db.insert(narrators).values(
		[source, tied, hidden].map((id) => ({
			id,
			title,
			ownerUserId: id === tied ? creator : other,
			visibility: "private" as const,
			createdAt: stamp,
			updatedAt: stamp,
		})),
	);
	await db.insert(aclGrants).values({
		id: "scheduled-source-grant",
		scopeType: "narrator",
		scopeId: source,
		principalType: "user",
		principalId: creator,
		capability: "read",
		createdAt: stamp,
	});
	sqlite.run(
		`INSERT INTO narrator_messages (id,narrator_id,role,origin,content_text,content_json,created_at)
		 VALUES ('scheduled-recall-message', ?, 'user', 'user', ?, ?, ?)`,
		[source, body, JSON.stringify([{ type: "text", text: body }]), stamp],
	);
	await db.insert(narratorMessageRefs).values({
		id: "scheduled-recall-ref",
		narratorId: source,
		messageId: "scheduled-recall-message",
		seq: 1,
	});
	await insertToolCalls(db, {
		id: "scheduled-saved-tool-row",
		narratorId: source,
		messageId: "scheduled-recall-message",
		toolUseId: "scheduled-saved-tool",
		toolName: "Read",
		status: "success",
		outputJson: { output: "evidence contents" },
		createdAt: stamp,
	});
}

const list = {
	action: "list_conversations",
	all_narrators: true,
	title: "进展 %_",
	from: "2026-01-02",
	to: "2026-01-02",
	limit: 1,
};
const cross = { all_narrators: true, narrator_id: source };
const reads = [
	{ action: "search", query: "document" },
	{ action: "read_conversation", include_tool_calls: true },
	{ action: "read_message", message_id: "scheduled-recall-message", max_chars: 20 },
	{ action: "read_tool_call", tool_call_id: "scheduled-saved-tool", part: "output", max_chars: 20 },
];

function context(
	narratorId: string,
	taskId: string,
	extra: Partial<ToolContext> = {},
): ToolContext {
	return {
		narratorId,
		userId: creator,
		scheduledTaskId: taskId,
		cwd: testEnvironment.narraforkHome,
		signal: AbortSignal.timeout(15_000),
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" }),
		...extra,
	};
}

// One end-to-end run through scheduler dispatch, first model request, audited
// ToolSearch, Recall discovery/paging and exact history reads, without a live provider.
test("scheduled Recall discovers and reads only authorized evidence, including after delegation", async () => {
	await setup();
	settings.agent.defaultNarratorVisibility = "private";
	settings.agent.autoContinuationMode = "off";
	settings.routines = { enabledRoutines: [], disabledRoutines: [], toolModes: { recall: "auto" } };
	await customSubagentService.create({
		name: "history-reviewer",
		description: "Reviews saved history.",
		toolAccess: "custom",
		customTools: ["Recall"],
		defaultModel: "",
		prompt: "Review the history by Recall.",
	});
	const task = await scheduledTaskService.create({
		name: "Scheduled Recall",
		createdBy: creator,
		cronExpr: "0 3 * * *",
		model: "recallfixture:test",
		prompt: "Review my recent history.",
		cwd: testEnvironment.narraforkHome,
	});

	const start = runService.startNarratorRun;
	let parentId: string | undefined;
	const started = Promise.withResolvers<Awaited<ReturnType<typeof start>>>();
	let childHandle: Awaited<ReturnType<typeof start>> | undefined;
	const capture = spyOn(runService, "startNarratorRun").mockImplementation(async (req) => {
		if (!parentId && req.scheduledTaskId === task.id) parentId = req.narratorId;
		const handle = await start(req);
		if (req.narratorId === parentId) started.resolve(handle);
		else if (req.initialExecutionSegmentId) childHandle = handle;
		return handle;
	});
	async function toolOutput(toolUseId: string) {
		const row = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, toolUseId),
			}),
		);
		if (!row || row.status !== "success")
			throw new Error(`Unexpected ${toolUseId} tool result: ${JSON.stringify(row)}`);
		return historyStrings(row.outputJson);
	}
	let pass = 0;
	let childPass = 0;
	const provider: ProviderAdapter = {
		formatTools: (tools) => tools.map(({ name }) => ({ name })),
		buildHistory: rowsAsHistory,
		injectSystemPrompt(history, systemPrompt) {
			history.unshift({ role: "system", content: systemPrompt });
		},
		async *chat(params) {
			const input = `${modelInputText(params)}\n${historyStrings(params.toolResults)}`;
			const names = (params.tools ?? []) as { name: string }[];
			if (params.stickySessionKey !== parentId && parentId) {
				childPass++;
				if (childPass === 1) {
					expect(names.some(({ name }) => name === "Recall")).toBe(true);
					yield {
						toolUses: [
							{ toolUseId: "child-read", name: "Recall", input: { ...reads[2], ...cross } },
							{
								toolUseId: "child-forbidden",
								name: "Recall",
								input: { ...reads[0], ...cross, narrator_id: hidden },
							},
						],
					};
				} else yield { text: "Child reviewed authorized material." };
				return;
			}
			pass++;
			if (pass === 1) {
				expect(input).toContain('ToolSearch (query: "Recall", limit: 1)');
				expect(names.some(({ name }) => name === "Recall")).toBe(false);
				yield {
					toolUses: [
						{ toolUseId: "discover", name: "ToolSearch", input: { query: "Recall", limit: 1 } },
					],
				};
			} else if (pass === 2) {
				expect(names.some(({ name }) => name === "Recall")).toBe(true);
				yield { toolUses: [{ toolUseId: "list", name: "Recall", input: list }] };
			} else if (pass === 3) {
				const listed = await toolOutput("list");
				expect(listed).toContain(`narrator=${source}`);
				expect(listed).not.toContain(hidden);
				const next = listed.split("\n").find((line) => line.startsWith("Older page: "));
				if (!next) throw new Error("Recall must return an older page continuation");
				yield {
					toolUses: [
						{
							toolUseId: "page",
							name: "Recall",
							input: JSON.parse(next.slice("Older page: ".length)),
						},
					],
				};
			} else if (pass === 4) {
				const paged = await toolOutput("page");
				expect(paged).toContain(`narrator=${tied}`);
				expect(paged).not.toContain(hidden);
				yield {
					toolUses: reads.map((read, i) => ({
						toolUseId: `read-${i}`,
						name: "Recall",
						input: { ...read, ...cross },
					})),
				};
			} else if (pass === 5) {
				expect(await toolOutput("read-0")).toContain(
					"Original 进展 >>>document<<< with complete source text",
				);
				expect(await toolOutput("read-1")).toContain(body);
				expect(await toolOutput("read-2")).toContain("Original 进展");
				expect(await toolOutput("read-3")).toContain("evidence ");
				settings.routines.toolModes = { recall: "resident" };
				yield {
					toolUses: [
						{
							toolUseId: "delegate-review",
							name: "Agent",
							input: {
								subagent_type: "history-reviewer",
								prompt: "Review the saved history.",
								description: "Review history",
							},
						},
					],
				};
			} else {
				const receipt = await toolOutput("delegate-review");
				expect(receipt).toContain("nf-agent://open?id=");
				expect(receipt).not.toContain("Child reviewed authorized material.");
				expect(input).not.toContain("Child reviewed authorized material.");
				yield { text: "Reviewed saved history." };
			}
		},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
	};
	const unregister = registerExternalProviderResolver({
		resolve: (name) => (name === "recallfixture" ? provider : null),
		listReadiness: () => [],
	});
	try {
		const launched = await scheduledTaskService.launchNarrator(task);
		expect(launched.status).toBe("success");
		const narratorId = launched.narratorId;
		if (!narratorId) throw new Error("Scheduler did not create a narrator");
		const handle = await started.promise;
		expect(await handle.completion).toMatchObject({
			hasError: false,
			finalText: "Reviewed saved history.",
		});
		expect(pass).toBe(6);
		if (!childHandle) throw new Error("The Agent receipt did not admit an independent child");
		expect(await childHandle.completion).toMatchObject({
			hasError: false,
			finalText: "Child reviewed authorized material.",
		});
		expect(await toolOutput("delegate-review")).not.toContain(
			"Child reviewed authorized material.",
		);
		expect(childPass).toBe(2);
		expect(await toolOutput("child-read")).toContain("Original 进展");
		const forbidden = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "child-forbidden"),
			}),
		);
		expect(forbidden?.status).toBe("fail");
		expect(historyStrings(forbidden?.outputJson)).toContain("not readable");
		const audited = await db
			.select()
			.from(narratorToolCalls)
			.where(
				and(eq(narratorToolCalls.narratorId, narratorId), eq(narratorToolCalls.toolName, "Recall")),
			);
		expect(audited.filter((call) => call.status === "success")).toHaveLength(6);

		const ctx = context(narratorId, task.id);
		const missing = context(narratorId, task.id, { userId: null });
		const delegated = await db.query.narrators.findFirst({
			where: eq(narrators.parentNarratorId, narratorId),
		});
		if (!delegated) throw new Error("Scheduled run did not delegate to the configured subagent");
		expect(delegated.runtimeRegistrationJson?.run).toMatchObject({
			scheduledTaskId: task.id,
			principal: { userId: creator },
		});
		const child = context(delegated.id, task.id, { parentNarratorId: narratorId });
		for (const read of reads) {
			expect(await recallTool.execute({ ...read, ...cross }, missing)).toMatchObject({
				isError: true,
			});
			expect(
				await recallTool.execute({ ...read, ...cross, narrator_id: hidden }, ctx),
			).toMatchObject({ isError: true });
			expect((await recallTool.execute({ ...read, ...cross }, child)).isError).not.toBe(true);
		}
		for (const read of [reads[0], reads[3]]) {
			expect(await recallTool.execute({ ...read, all_narrators: true }, ctx)).toMatchObject({
				isError: true,
			});
		}
		expect(await recallTool.execute(list, missing)).toMatchObject({ isError: true });
		expect(
			await recallTool.execute(
				{ ...list, conversation_cursor: { createdAt: stamp, narratorId: "0" } },
				ctx,
			),
		).toMatchObject({ metadata: { results: [], hasMore: false, nextCursor: null } });

		await db.insert(aclGrants).values({
			id: "scheduled-destination-grant",
			scopeType: "narrator",
			scopeId: narratorId,
			principalType: "user",
			principalId: other,
			capability: "read",
			createdAt: stamp,
		});
		expect(await recallTool.execute(list, ctx)).toMatchObject({
			isError: true,
			output: expect.stringContaining("unshared private"),
		});
		expect(await recallTool.execute({ ...reads[1], ...cross }, child)).toMatchObject({
			isError: true,
		});
		await db.delete(aclGrants).where(eq(aclGrants.id, "scheduled-destination-grant"));
		await db.insert(narratorPublicShares).values({
			id: "scheduled-public-share",
			narratorId,
			tokenHash: "test",
			guestName: "test",
			createdAt: stamp,
		});
		expect(await recallTool.execute(list, ctx)).toMatchObject({ isError: true });
		await db
			.update(narratorPublicShares)
			.set({ revokedAt: stamp })
			.where(eq(narratorPublicShares.id, "scheduled-public-share"));
		await db.update(narrators).set({ visibility: "public" }).where(eq(narrators.id, narratorId));
		expect(await recallTool.execute(list, ctx)).toMatchObject({ isError: true });
		await db.update(narrators).set({ visibility: "private" }).where(eq(narrators.id, narratorId));

		// Revoke the lookahead after the page SELECT: even hasMore must not be published.
		await db.update(narrators).set({ ownerUserId: other }).where(eq(narrators.id, tied));
		await db.insert(aclGrants).values({
			id: "scheduled-lookahead-grant",
			scopeType: "narrator",
			scopeId: tied,
			principalType: "user",
			principalId: creator,
			capability: "read",
			createdAt: stamp,
		});
		let listChecks = 0;
		expect(
			await recallTool.execute(list, {
				...ctx,
				recheckAuthorization: async () => {
					if (++listChecks === 2)
						await db.delete(aclGrants).where(eq(aclGrants.id, "scheduled-lookahead-grant"));
				},
			}),
		).toEqual({
			isError: true,
			output: "Conversation access changed while listing. Retry the same page.",
		});
		await db.update(narrators).set({ ownerUserId: creator }).where(eq(narrators.id, tied));

		const firstBody = await recallTool.execute({ ...reads[2], ...cross }, child);
		expect(firstBody).toMatchObject({ metadata: { nextOffset: 20, hasMore: true } });
		let checks = 0;
		const revokedDuringRead = await recallTool.execute(
			{ ...reads[2], ...cross, offset: 20 },
			{
				...child,
				recheckAuthorization: async () => {
					if (++checks === 2)
						await db.delete(aclGrants).where(eq(aclGrants.id, "scheduled-source-grant"));
				},
			},
		);
		expect(checks).toBe(2);
		expect(revokedDuringRead).toEqual({
			isError: true,
			output: "The requested conversation is unavailable or not readable by the execution user.",
		});
		expect(await recallTool.execute({ ...reads[2], ...cross, offset: 20 }, child)).toMatchObject({
			isError: true,
		});
		for (const read of reads) {
			expect(await recallTool.execute({ ...read, ...cross }, ctx)).toMatchObject({ isError: true });
		}
		expect(await recallTool.execute(list, ctx)).toMatchObject({
			metadata: { results: [{ narratorId: tied }], hasMore: false },
		});
		await db.delete(scheduledTasks).where(eq(scheduledTasks.id, task.id));
		expect(await recallTool.execute(list, ctx)).toMatchObject({
			isError: true,
			output: expect.stringContaining("verified execution user"),
		});
	} finally {
		unregister();
		capture.mockRestore();
	}
}, 45_000);
