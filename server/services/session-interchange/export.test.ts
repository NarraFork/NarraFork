/**
 * Session export against a real isolated DB (temp NARRAFORK_HOME via the test preload).
 *
 * The fixture is built through the importer, so these tests double as a
 * NarraFork-side round trip: interchange → DB rows → interchange → CLI files →
 * parsed back by the same readers the importer uses.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { GEN_UI_PUBLIC_SUMMARY } from "@shared/gen-ui-public";
import { parseClaudeCodeSession } from "@shared/session-interchange/claude-code/parse";
import { parseCodexSession } from "@shared/session-interchange/codex/parse";
import type { InterchangeSession } from "@shared/session-interchange/model";
import { clearedToolOutput, historyClearedText } from "@shared/storage-retention";
import { and, eq } from "drizzle-orm";
import { setStoredToolOutput } from "../../../tests/tool-output";
import { db, sqlite } from "../../db";
import { narratorMessages, narratorQuestions, narratorToolCalls, users } from "../../db/schema";
import { settings } from "../../lib/settings";
// Loaded before the modules under test: the narrator service graph has an import
// cycle that only resolves when narrator-service is the first of them evaluated,
// which is also the order the running server loads them in.
import { narratorService } from "../narrator-service";
import { exportNarratorSession, narratorToInterchange } from "./export";
import { importInterchangeSession } from "./import";

const TAG = Date.now();
const USER = `export-user-${TAG}`;
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

beforeAll(async () => {
	await db.insert(users).values({
		id: USER,
		username: USER,
		passwordHash: "x",
		role: "user",
		createdAt: new Date().toISOString(),
	});
});

function fixture(tag: string): InterchangeSession {
	const bash = `bash-${tag}`;
	const agent = `agent-${tag}`;
	return {
		source: "claude-code",
		externalId: `ext-${tag}`,
		title: "Export fixture",
		cwd: "/work/project",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:01:00.000Z",
		messages: [
			{
				role: "user",
				timestamp: "2026-01-01T00:00:00.000Z",
				blocks: [
					{ type: "text", text: "list files" },
					{ type: "image", mediaType: "image/png", data: PNG },
				],
			},
			{
				role: "assistant",
				timestamp: "2026-01-01T00:00:01.000Z",
				model: "claude-x",
				blocks: [
					{ type: "reasoning", text: "unsigned thought" },
					{ type: "text", text: "running ls" },
					{ type: "tool_use", id: bash, name: "Bash", input: { command: "ls" } },
					{
						type: "tool_use",
						id: agent,
						name: "Agent",
						input: { prompt: "explore", subagent_type: "explore" },
						subagentRef: "sub-1",
					},
				],
			},
			{
				role: "tool_result",
				timestamp: "2026-01-01T00:00:02.000Z",
				toolUseId: bash,
				output: "a.txt\nb.txt",
				isError: false,
			},
			{
				role: "tool_result",
				timestamp: "2026-01-01T00:00:03.000Z",
				toolUseId: agent,
				output: "found two files",
				isError: false,
			},
			{
				role: "assistant",
				timestamp: "2026-01-01T00:00:04.000Z",
				blocks: [{ type: "text", text: "two files" }],
			},
		],
		subagents: [
			{
				ref: "sub-1",
				parentToolUseId: agent,
				subagentType: "explore",
				messages: [
					{
						role: "user",
						timestamp: "2026-01-01T00:00:02.100Z",
						blocks: [{ type: "text", text: "explore" }],
					},
					{
						role: "assistant",
						timestamp: "2026-01-01T00:00:02.200Z",
						blocks: [{ type: "text", text: "found two files" }],
					},
				],
			},
		],
		warnings: [],
	};
}

async function importFixture(tag: string) {
	return importInterchangeSession(fixture(tag), {
		ownerUserId: USER,
		source: { format: "claude-code" },
	});
}

async function importRetentionFixture(tag: string) {
	const base = fixture(tag);
	// The importer now flattens GenUI; seed the legacy ledger directly after import.
	const oldTools = ["Write", "Edit", "StructSed", "LegacyUI"];
	return importInterchangeSession(
		{
			...base,
			subagents: [],
			messages: [
				{
					role: "assistant",
					timestamp: "2026-01-01T00:00:01.000Z",
					blocks: [
						{ type: "text", text: "old assistant prose" },
						...oldTools.map((name) => ({
							type: "tool_use" as const,
							id: `${name}-${tag}`,
							name,
							input: {},
						})),
					],
				},
				...oldTools.map((name) => ({
					role: "tool_result" as const,
					timestamp: "2026-01-01T00:00:02.000Z",
					toolUseId: `${name}-${tag}`,
					output: "old-ledger-output-secret",
					isError: false,
				})),
				{
					role: "assistant",
					timestamp: "2026-01-01T00:00:03.000Z",
					blocks: [
						{ type: "text", text: "recent assistant prose" },
						{
							type: "tool_use",
							id: `live-${tag}`,
							name: "Bash",
							input: { command: "recent command" },
						},
					],
				},
				{
					role: "tool_result",
					timestamp: "2026-01-01T00:00:04.000Z",
					toolUseId: `live-${tag}`,
					output: "recent output",
					isError: false,
				},
			],
		},
		{ ownerUserId: USER, source: { format: "claude-code" } },
	);
}

function lines(content: string): string[] {
	return content.split("\n").filter(Boolean);
}

describe("narratorToInterchange", () => {
	test("reads back the transcript, results, image bytes and subagent", async () => {
		const tag = `read-${TAG}`;
		const imported = await importFixture(tag);
		const session = await narratorToInterchange(imported.narratorId);

		expect(session.source).toBe("narrafork");
		expect(session.cwd).toBe("/work/project");
		expect(session.messages.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"tool_result",
			"tool_result",
			"assistant",
		]);
		const user = session.messages[0];
		expect(user?.role === "user" && user.blocks.map((b) => b.type)).toEqual(["text", "image"]);
		const image = user?.role === "user" ? user.blocks[1] : undefined;
		expect(image?.type === "image" && image.data.length > 0).toBe(true);

		const assistant = session.messages[1];
		const agentBlock =
			assistant?.role === "assistant"
				? assistant.blocks.find((b) => b.type === "tool_use" && b.name === "Agent")
				: undefined;
		const subagentId = imported.subagentIds[0];
		expect(agentBlock?.type === "tool_use" && agentBlock.subagentRef).toBe(subagentId);

		expect(session.subagents).toHaveLength(1);
		expect(session.subagents[0]).toMatchObject({
			ref: subagentId,
			// Import rewrote the id; the subagent must hang off the same call the transcript shows.
			parentToolUseId: agentBlock?.type === "tool_use" ? agentBlock.id : "missing",
			subagentType: "explore",
		});
		expect(session.subagents[0]?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
	});

	test("an unfinished call is left out instead of exported unpaired", async () => {
		const tag = `open-${TAG}`;
		const base = fixture(tag);
		const imported = await importInterchangeSession(
			{
				...base,
				subagents: [],
				messages: [
					base.messages[0],
					{
						role: "assistant",
						timestamp: "2026-01-01T00:00:01.000Z",
						blocks: [
							{ type: "text", text: "starting" },
							{ type: "tool_use", id: `open-call-${tag}`, name: "Bash", input: { command: "x" } },
						],
					},
				] as InterchangeSession["messages"],
			},
			{ ownerUserId: USER, source: { format: "claude-code" } },
		);
		// The importer records a missing result as a failed call; mark it running to
		// model a call that was still in flight when the export was taken.
		await db
			.update(narratorToolCalls)
			.set({ status: "running" })
			.where(eq(narratorToolCalls.narratorId, imported.narratorId));

		const session = await narratorToInterchange(imported.narratorId);
		const assistant = session.messages.find((m) => m.role === "assistant");
		expect(assistant?.role === "assistant" && assistant.blocks.map((b) => b.type)).toEqual([
			"text",
		]);
		expect(session.messages.some((m) => m.role === "tool_result")).toBe(false);
	});

	test("a narrator with no conversation is rejected", async () => {
		const narrator = await narratorService.create({ title: "empty", ownerUserId: USER });
		await expect(narratorToInterchange(narrator.id)).rejects.toThrow(/no conversation/);
	});
});

describe("exportNarratorSession", () => {
	test("GenUI is static in both CLI files, even for incomplete and child calls", async () => {
		const imported = await importFixture(`private-ui-${TAG}`);
		const childId = imported.subagentIds[0] ?? "";
		const placeholder = { type: "text", text: GEN_UI_PUBLIC_SUMMARY } as const;
		const input = { action: "request", source: "private-ui-source" };
		// Seed stored calls directly: the CLI importer must not create interactive cards.
		const [main, orphan] = await db
			.select()
			.from(narratorMessages)
			.where(eq(narratorMessages.narratorId, imported.narratorId))
			.orderBy(narratorMessages.createdAt)
			.offset(1)
			.limit(2);
		const [child] = await db
			.select()
			.from(narratorMessages)
			.where(eq(narratorMessages.narratorId, childId))
			.orderBy(narratorMessages.createdAt)
			.offset(1)
			.limit(1);
		if (!main || !orphan || !child) throw new Error("Missing fixture messages");
		const form = { type: "tool_use", name: "GenUI", id: `form-${TAG}`, input };
		await db
			.update(narratorMessages)
			.set({
				contentJson: [form, ...(main.contentJson as unknown[])],
				contentText: "private-ui-fallback",
			})
			.where(eq(narratorMessages.id, main.id));
		await db
			.update(narratorMessages)
			.set({
				contentJson: [{ ...form, id: `orphan-${TAG}` }],
				contentText: "private-ui-orphan-fallback",
			})
			.where(eq(narratorMessages.id, orphan.id));
		await db
			.update(narratorMessages)
			.set({
				contentJson: [],
				contentText: "private-ui-child-fallback",
			})
			.where(eq(narratorMessages.id, child.id));
		const call = {
			id: `ui-call-${TAG}`,
			narratorId: main.narratorId,
			messageId: main.id,
			toolUseId: form.id,
			toolName: "GenUI",
			status: "success" as const,
			inputJson: input,
			createdAt: main.createdAt,
		};
		await db.insert(narratorToolCalls).values([
			call,
			{
				...call,
				id: `ui-legacy-${TAG}`,
				toolName: "Other",
				toolUseId: `ui-legacy-use-${TAG}`,
				inputJson: { ...input, _originalToolName: "GenUI" },
				status: "fail",
				errorMessage: "private-ui-error",
			},
			{
				...call,
				id: `ui-child-${TAG}`,
				narratorId: childId,
				messageId: child.id,
				toolUseId: `ui-child-use-${TAG}`,
				status: "running",
				inputJson: { ...input, action: "render" },
			},
		]);
		setStoredToolOutput(sqlite, call.id, JSON.stringify({ _text: "private-ui-receipt" }));

		const session = await narratorToInterchange(imported.narratorId);
		const assistant = session.messages[1];
		expect(assistant?.role === "assistant" && assistant.blocks[0]).toEqual(placeholder);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", blocks: [placeholder] });
		expect(session.subagents[0]?.messages.at(-1)).toMatchObject({
			role: "assistant",
			blocks: [placeholder],
		});
		expect(
			session.messages.filter((message) => message.role === "tool_result").map((m) => m.output),
		).toEqual(["a.txt\nb.txt", "found two files"]);
		expect(JSON.stringify(session)).not.toContain("private-ui-");
		for (const format of ["claude-code", "codex"] as const) {
			const result = await exportNarratorSession(imported.narratorId, { format });
			const content = result.files.map((file) => file.content).join("\n");
			expect(content).toContain(GEN_UI_PUBLIC_SUMMARY);
			expect(content).not.toContain("private-ui-");
			expect(content).not.toContain("GenUI");
			expect(content).toContain("running ls");
		}

		// Even if only a result survives, its denormalized content is not assistant prose.
		await db
			.update(narratorMessages)
			.set({
				contentJson: [
					{ type: "tool_result", tool_use_id: "missing", content: "private-ui-receipt" },
				],
			})
			.where(eq(narratorMessages.id, orphan.id));
		const orphaned = await narratorToInterchange(imported.narratorId);
		expect(JSON.stringify(orphaned.messages)).not.toContain("private-ui-");
		expect(orphaned.warnings).toContainEqual({ kind: "orphan_tool_result", count: 1 });
	});

	test("GenUI decisions are static user turns, including archived and child receipts", async () => {
		const { readEnvelopeBody, writeEnvelopeBody } = await import("../narrator-body-writes");
		const { commitInputRequest, setQuestionServiceSeam } =
			await import("../narrator-question-service");
		const { narratorStore } = await import("../narrator-store");
		const { EXPORT_PAGE_REFS } = await import("../narrator-export");
		const base = fixture(`receipts-${TAG}`);
		// The request and its eventual answer need not be in the same transcript page.
		for (let i = 0; i < EXPORT_PAGE_REFS; i++)
			base.messages.push({
				role: "user",
				timestamp: base.updatedAt,
				blocks: [{ type: "text", text: "ordinary prose" }],
			});
		const { narratorId, subagentIds } = await importInterchangeSession(base, {
			ownerUserId: USER,
			source: { format: "claude-code" },
		});
		const [call] = await db
			.update(narratorToolCalls)
			.set({ toolName: "GenUI", inputJson: { action: "request" } })
			.where(
				and(eq(narratorToolCalls.narratorId, narratorId), eq(narratorToolCalls.toolName, "Bash")),
			)
			.returning();
		if (!call) throw new Error("Missing fixture call");
		const [request] = await db
			.insert(narratorQuestions)
			.values({
				id: `private-request-${TAG}`,
				narratorId,
				toolCallId: call.id,
				toolUseId: call.toolUseId,
				origin: "input_request",
				assignedUserId: USER,
				questionsJson: { title: "private-title" },
				context: "private-context",
				createdAt: call.createdAt,
			})
			.returning();
		if (!request) throw new Error("Missing fixture request");
		const previous = setQuestionServiceSeam({
			scheduleQuestionAnswerDelivery: async () => ({ ready: true, started: false }),
		});
		const decision = await commitInputRequest(
			request,
			{ userId: USER },
			{
				assignmentVersion: 1,
				submissionId: "private-submit",
				assertAuthorized: () => {},
				answer: { message: "private-action", fields: { note: "private-answer" } },
			},
		).finally(() => setQuestionServiceSeam(previous));
		if (!decision.ok || !decision.record.answerMessageId) throw new Error("Missing fixture answer");
		const id = decision.record.answerMessageId;
		const stored = readEnvelopeBody(db, id);
		if (!Array.isArray(stored)) throw new Error("Missing receipt body");
		const { origin, ...legacyBody } = stored[0].body;
		expect(origin).toBe("input_request");
		expect(stored[0].modelText).toContain("private-answer");

		const injection = { type: "system_injection", source: "async_question" };
		const body = {
			kind: "asyncQuestionAnswers",
			outcome: "dismissed",
			items: [{ questionId: "form", header: "Title", answer: "" }],
		};
		await narratorStore.appendInput(subagentIds[0] ?? "", "private-close", [
			{
				...injection,
				modelText: "private-close",
				body: { ...body, origin: "input_request", questionId: "private-child" },
			},
		]);
		// A regular questionnaire can have the very same form key. Never match by key or prose.
		const ordinary = "ordinary questionnaire: GenUI async_question";
		await narratorStore.appendInput(narratorId, ordinary, [
			{ ...injection, body, modelText: ordinary },
		]);
		const placeholder = { role: "user", blocks: [{ type: "text", text: GEN_UI_PUBLIC_SUMMARY }] };
		const current = await narratorToInterchange(narratorId);
		expect(current.messages.at(-2)).toMatchObject(placeholder);
		expect(current.subagents[0]?.messages.at(-1)).toMatchObject(placeholder);

		// Exercise a legacy sibling text block without the marker. First rely on the indexed
		// association, then simulate an archive retaining only the GenUI result and transcript.
		db.transaction((tx) =>
			writeEnvelopeBody(tx, id, [
				{ type: "text", text: stored[0].modelText },
				{ ...injection, body: legacyBody },
			]),
		);
		expect((await narratorToInterchange(narratorId)).messages.at(-2)).toMatchObject(placeholder);
		await db.delete(narratorQuestions).where(eq(narratorQuestions.id, request.id));
		setStoredToolOutput(
			sqlite,
			call.id,
			JSON.stringify({ _metadata: { genUiRequest: { version: 1, requestId: request.id } } }),
		);
		for (const format of ["claude-code", "codex"] as const) {
			const result = await exportNarratorSession(narratorId, { format });
			const content = result.files.map((file) => file.content).join("\n");
			expect(content).toContain(GEN_UI_PUBLIC_SUMMARY);
			expect(content).not.toContain("private-");
			expect(content).not.toContain(id);
			expect(content).toContain(ordinary);
			expect(content).toContain("ordinary prose");
		}

		// A surviving request link must not replace the retention tombstone.
		await db
			.insert(narratorQuestions)
			.values({ ...request, status: "answered", answerMessageId: id });
		const cleared = historyClearedText(request.createdAt);
		db.transaction((tx) => writeEnvelopeBody(tx, id, [cleared]));
		expect((await narratorToInterchange(narratorId)).messages.at(-2)).toMatchObject({
			blocks: [{ type: "text", text: cleared.text }],
		});
	});

	test("cleared tool pairs export as text without their retained replay input", async () => {
		const imported = await importRetentionFixture(`cleared-${TAG}`);
		const tools = await db
			.select()
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.narratorId, imported.narratorId));
		for (const tool of tools) {
			if (tool.toolName === "Bash") continue;
			await db
				.update(narratorToolCalls)
				.set({
					toolName: tool.toolName === "LegacyUI" ? "GenUI" : tool.toolName,
					inputJson: {
						file_path: "/private/retained-session-secret",
						content: "retained-session-secret",
					},
					outputCleared: true,
				})
				.where(eq(narratorToolCalls.id, tool.id));
			// Retention writes the cleared marker as the call's result, where results now live.
			setStoredToolOutput(
				sqlite,
				tool.id,
				JSON.stringify(clearedToolOutput("2026-07-17T12:00:00.000Z")),
			);
		}
		// Legacy calls may exist only in the ledger, without a content tool_use block.
		const [oldMessage] = await db
			.select({ id: narratorMessages.id, contentJson: narratorMessages.contentJson })
			.from(narratorMessages)
			.where(eq(narratorMessages.narratorId, imported.narratorId))
			.orderBy(narratorMessages.createdAt)
			.limit(1);
		expect(oldMessage).toBeDefined();
		await db
			.update(narratorMessages)
			.set({
				contentJson: (oldMessage?.contentJson as Array<{ name?: string }>).filter(
					(block) => block.name !== "LegacyUI",
				),
			})
			.where(eq(narratorMessages.id, oldMessage?.id ?? ""));
		const session = await narratorToInterchange(imported.narratorId);
		const calls = session.messages.flatMap((message) =>
			message.role === "assistant"
				? message.blocks.filter((block) => block.type === "tool_use")
				: [],
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.type === "tool_use" && calls[0].name).toBe("Bash");
		expect(session.messages.filter((message) => message.role === "tool_result")).toHaveLength(1);
		for (const format of ["claude-code", "codex"] as const) {
			const result = await exportNarratorSession(imported.narratorId, { format });
			const content = result.files.map((file) => file.content).join("\n");
			expect(content).not.toContain("retained-session-secret");
			expect(content).not.toContain("old-ledger-output-secret");
			for (const name of ["Write", "Edit", "StructSed", "GenUI"]) {
				expect(content).toContain(`[Tool details cleared: ${name}]`);
			}
			const parsed =
				format === "claude-code"
					? parseClaudeCodeSession({ main: lines(result.files[0]?.content ?? "") })
					: parseCodexSession({ main: lines(result.files[0]?.content ?? "") });
			expect(parsed.messages.filter((message) => message.role === "tool_result")).toHaveLength(1);
			expect(JSON.stringify(parsed)).toContain("recent command");
			expect(JSON.stringify(parsed)).toContain("recent output");
		}
		expect(
			JSON.stringify(
				await db
					.select({ input: narratorToolCalls.inputJson })
					.from(narratorToolCalls)
					.where(eq(narratorToolCalls.narratorId, imported.narratorId)),
			),
		).toContain("retained-session-secret");
	});

	test.each(["cleared", "suppressed"] as const)(
		"%s message bodies never replay their old tool ledger",
		async (kind) => {
			const imported = await importRetentionFixture(`${kind}-body-${TAG}`);
			const [oldMessage] = await db
				.select({ id: narratorMessages.id })
				.from(narratorMessages)
				.where(eq(narratorMessages.narratorId, imported.narratorId))
				.orderBy(narratorMessages.createdAt)
				.limit(1);
			const text = kind === "cleared" ? "[History cleared]" : "new human edit";
			const contentJson =
				kind === "cleared"
					? [historyClearedText("2026-07-17T12:00:00.000Z")]
					: [{ type: "text", text, historyToolsSuppressed: true }];
			await db
				.update(narratorMessages)
				.set({ contentJson, contentText: text })
				.where(eq(narratorMessages.id, oldMessage?.id ?? ""));
			for (const format of ["claude-code", "codex"] as const) {
				const result = await exportNarratorSession(imported.narratorId, { format });
				const content = result.files.map((file) => file.content).join("\n");
				expect(content).toContain(text);
				expect(content).not.toContain("old-ledger-output-secret");
				expect(content).not.toContain("old assistant prose");
				expect(content).toContain("recent assistant prose");
				expect(content).toContain("recent command");
				expect(content).toContain("recent output");
				const parsed =
					format === "claude-code"
						? parseClaudeCodeSession({ main: lines(result.files[0]?.content ?? "") })
						: parseCodexSession({ main: lines(result.files[0]?.content ?? "") });
				expect(parsed.messages.filter((message) => message.role === "tool_result")).toHaveLength(1);
			}
		},
	);

	test("Claude Code: files parse back with the same conversation and sidechain", async () => {
		const imported = await importFixture(`cc-${TAG}`);
		const result = await exportNarratorSession(imported.narratorId, { format: "claude-code" });

		expect(result.cwd).toBe("/work/project");
		expect(result.resumeCommand).toBe(`cd /work/project && claude --resume ${result.sessionId}`);
		const [main, ...rest] = result.files;
		expect(main?.relativePath).toEqual(["projects", "-work-project", `${result.sessionId}.jsonl`]);
		const sidechain = rest.find((f) => f.relativePath.at(-1)?.endsWith(".jsonl"));
		const meta = rest.find((f) => f.relativePath.at(-1)?.endsWith(".meta.json"));
		expect(sidechain?.relativePath.slice(0, 4)).toEqual([
			"projects",
			"-work-project",
			result.sessionId,
			"subagents",
		]);
		expect(JSON.parse(meta?.content ?? "{}")).toMatchObject({ agentType: "explore" });

		// Unsigned reasoning is never written as thinking.
		expect(result.warnings.some((w) => w.kind === "dropped_reasoning")).toBe(true);

		const parsed = parseClaudeCodeSession({
			main: lines(main?.content ?? ""),
			subagents: [{ lines: lines(sidechain?.content ?? "") }],
		});
		expect(parsed.externalId).toBe(result.sessionId);
		expect(parsed.messages.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"tool_result",
			"tool_result",
			"assistant",
		]);
		expect(parsed.subagents).toHaveLength(1);
		expect(parsed.subagents[0]?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
	});

	test("Codex: rollouts parse back, child linked through spawn_agent, index row appended", async () => {
		const imported = await importFixture(`codex-${TAG}`);
		const result = await exportNarratorSession(imported.narratorId, {
			format: "codex",
			codexModelProvider: "my-provider",
		});

		const rollouts = result.files.filter((f) => f.relativePath[0] === "sessions");
		expect(rollouts).toHaveLength(2);
		for (const file of rollouts) {
			expect(file.mode).toBe("create");
			const name = file.relativePath.at(-1) ?? "";
			expect(name).toMatch(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f-]{36}\.jsonl$/);
			const first = JSON.parse(lines(file.content)[0] ?? "{}");
			expect(first.type).toBe("session_meta");
			// The id inside must match the file name, or `codex resume <id>` misses it.
			expect(name).toContain(first.payload.id);
			expect(first.payload.model_provider).toBe("my-provider");
		}
		const index = result.files.find((f) => f.relativePath.join("/") === "session_index.jsonl");
		expect(index?.mode).toBe("append");
		expect(JSON.parse(index?.content ?? "{}")).toMatchObject({ id: result.sessionId });

		const main = rollouts.find((f) => f.relativePath.at(-1)?.includes(result.sessionId));
		const child = rollouts.find((f) => f !== main);
		const parsed = parseCodexSession({
			main: lines(main?.content ?? ""),
			children: [{ lines: lines(child?.content ?? "") }],
		});
		expect(parsed.externalId).toBe(result.sessionId);
		const roles = parsed.messages.map((m) => m.role);
		expect(roles.filter((r) => r === "user")).toHaveLength(1);
		expect(roles.filter((r) => r === "tool_result")).toHaveLength(2);
		expect(parsed.subagents).toHaveLength(1);
		expect(result.resumeCommand).toBe(`cd /work/project && codex resume ${result.sessionId}`);
	});

	test("an explicit cwd overrides the narrator's and is quoted in the command", async () => {
		const imported = await importFixture(`cwd-${TAG}`);
		const result = await exportNarratorSession(imported.narratorId, {
			format: "claude-code",
			cwd: "/home/me/my project",
		});
		expect(result.files[0]?.relativePath[1]).toBe("-home-me-my-project");
		expect(result.resumeCommand).toStartWith("cd '/home/me/my project' && claude --resume ");
	});

	test("only signatures from an official-API provider (or read from Claude Code) are replayed", async () => {
		settings.anthropicProviders = [
			{
				id: "offic001",
				name: "Official",
				prefix: "official",
				apiKey: "k",
				baseUrl: "https://api.anthropic.com/v1",
				defaultModel: "claude-x",
				officialApi: true,
			},
		];
		const imported = await importFixture(`sig-${TAG}`);
		const [assistant] = await db
			.select({ id: narratorMessages.id })
			.from(narratorMessages)
			.where(eq(narratorMessages.narratorId, imported.narratorId))
			.orderBy(narratorMessages.createdAt)
			.limit(1)
			.offset(1);
		await db
			.update(narratorMessages)
			.set({
				contentJson: [
					{
						type: "reasoning",
						text: "from official",
						providerMetadata: {
							anthropic: { signature: "SIG-OFFICIAL" },
							signatureSource: "official",
						},
					},
					{
						type: "reasoning",
						text: "from a gateway channel",
						providerMetadata: {
							anthropic: { signature: "SIG-NUG" },
							signatureSource: "nug:antigravity",
						},
					},
					{
						type: "reasoning",
						text: "legacy, no source",
						providerMetadata: { anthropic: { signature: "SIG-LEGACY" } },
					},
					{ type: "text", text: "answer" },
				],
			})
			.where(eq(narratorMessages.id, assistant?.id ?? ""));

		const result = await exportNarratorSession(imported.narratorId, { format: "claude-code" });
		const transcript = result.files[0]?.content ?? "";
		expect(transcript).toContain("SIG-OFFICIAL");
		expect(transcript).not.toContain("SIG-NUG");
		expect(transcript).not.toContain("SIG-LEGACY");
	});

	test("a Claude Code signature survives import → export back to Claude Code", async () => {
		const tag = `ccsig-${TAG}`;
		const base = fixture(tag);
		const imported = await importInterchangeSession(
			{
				...base,
				subagents: [],
				messages: [
					base.messages[0],
					{
						role: "assistant",
						timestamp: "2026-01-01T00:00:01.000Z",
						blocks: [
							{
								type: "reasoning",
								text: "cc thought",
								signature: { provider: "anthropic", value: "SIG-CC", officialAnthropic: true },
							},
							{ type: "text", text: "ok" },
						],
					},
				] as InterchangeSession["messages"],
			},
			{ ownerUserId: USER, source: { format: "claude-code" } },
		);
		const result = await exportNarratorSession(imported.narratorId, { format: "claude-code" });
		expect(result.files[0]?.content).toContain("SIG-CC");
	});
});
