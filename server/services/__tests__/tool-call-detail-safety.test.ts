import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { clearedToolOutput, isClearedToolOutput } from "@shared/storage-retention";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { testEnvironment } from "../../../tests/preload";
import { spyOnSql } from "../../../tests/sql-spy";
import { insertToolCalls, setStoredToolOutput } from "../../../tests/tool-output";
import { db, sqlite } from "../../db";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import * as readPool from "../../lib/db-worker/pool";
import { AppError, NotFoundError } from "../../lib/errors";
import { generateId } from "../../lib/id";
import { narratorRoutes } from "../../routes/narrators";
import { narratorService } from "../narrator-service";
import { readCommittedToolDetail } from "../narrator-tool-detail";
import * as subagentFileChanges from "../subagent-file-changes";

const createdUsers: string[] = [];
const createdNarrators: string[] = [];
const now = "2026-09-07T00:00:00.000Z";

function user() {
	const id = generateId();
	db.insert(users)
		.values({
			id,
			username: `detail-${id}`,
			passwordHash: "test-only",
			role: "user",
			createdAt: now,
		})
		.run();
	createdUsers.push(id);
	return id;
}

function narrator(ownerUserId = user()) {
	const id = generateId();
	db.insert(narrators)
		.values({ id, ownerUserId, visibility: "private", createdAt: now, updatedAt: now })
		.run();
	createdNarrators.push(id);
	return { id, ownerUserId };
}

function tool(
	narratorId: string,
	toolUseId: string,
	opts?: {
		toolName?: string;
		parentToolUseId?: string;
		inputJson?: unknown;
		outputJson?: unknown;
	},
) {
	const messageId = generateId();
	const id = generateId();
	db.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId,
			parentToolUseId: opts?.parentToolUseId ?? null,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: opts?.toolName ?? "Write" }],
			createdAt: now,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: generateId(), narratorId, messageId, seq: createdNarrators.length })
		.run();
	insertToolCalls(db, {
		id,
		narratorId,
		messageId,
		toolUseId,
		toolName: opts?.toolName ?? "Write",
		inputJson: opts?.inputJson ?? { content: "allowed input" },
		outputJson: opts?.outputJson ?? { content: "allowed output" },
		outputCleared: isClearedToolOutput(opts?.outputJson),
		executionIdentityVersion: 1,
		status: "success",
		createdAt: now,
	});
	return { id, messageId, toolUseId, narratorId };
}

function child(parent: ReturnType<typeof narrator>, parentTool: ReturnType<typeof tool>) {
	const record = narrator(parent.ownerUserId);
	db.update(narrators)
		.set({
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: parent.id,
			originToolCallId: parentTool.id,
		})
		.where(eq(narrators.id, record.id))
		.run();
	return record;
}

function share(messageId: string, narratorId: string) {
	db.insert(narratorMessageRefs).values({ id: generateId(), narratorId, messageId, seq: 1 }).run();
}

function removeRef(messageId: string, narratorId: string) {
	db.delete(narratorMessageRefs)
		.where(
			and(
				eq(narratorMessageRefs.messageId, messageId),
				eq(narratorMessageRefs.narratorId, narratorId),
			),
		)
		.run();
}

/** Observe actual SQLite projections, not a stubbed replacement service. */
function traceToolReads() {
	const queries: string[] = [];
	spyOnSql(sqlite).asked.mockImplementation((sql) => void queries.push(sql));
	return {
		queries,
		payloadReads: () =>
			// A length probe on input_json is discovery; octet_length on output_json is the cleared probe.
			queries.filter(
				(query) => query.includes('"input_json"') && !/octet_length\([^)]*input_json/.test(query),
			),
	};
}

function appFor(userId: string) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error) =>
		Response.json(
			{ error: error.message, code: error instanceof AppError ? error.code : "INTERNAL_ERROR" },
			{ status: error instanceof AppError ? error.statusCode : 500 },
		),
	);
	app.route("/api/narrators", narratorRoutes);
	return app;
}

function forgedForeignTool() {
	expect(process.env.HOME).toBe(testEnvironment.isolatedHome);
	expect(process.env.NARRAFORK_HOME).toBe(testEnvironment.narraforkHome);
	const own = narrator();
	const foreign = narrator();
	const parent = tool(own.id, "reused-parent-provider-id", { toolName: "Agent" });
	const secret = tool(foreign.id, "foreign-secret-tool", {
		parentToolUseId: parent.toolUseId,
		inputJson: { secret: "FOREIGN_INPUT_SECRET" },
		outputJson: { secret: "FOREIGN_OUTPUT_SECRET" },
	});
	return { own, foreign, parent, secret };
}

describe("outbound history aggregation respects narrator boundaries", () => {
	for (const surface of ["page", "catch-up", "anchor"] as const) {
		test(`${surface} does not load a foreign primary as inline child text or tool IO`, async () => {
			const own = narrator();
			const foreign = narrator();
			const boundary = tool(own.id, "boundary");
			const parent = tool(own.id, "reused-inline-parent", { toolName: "Read" });
			db.update(narratorMessageRefs)
				.set({ seq: 1 })
				.where(eq(narratorMessageRefs.messageId, boundary.messageId))
				.run();
			db.update(narratorMessageRefs)
				.set({ seq: 2 })
				.where(eq(narratorMessageRefs.messageId, parent.messageId))
				.run();
			const secret = tool(foreign.id, "secret-child", {
				parentToolUseId: parent.toolUseId,
				inputJson: { secret: "FOREIGN_INLINE_INPUT" },
				outputJson: { secret: "FOREIGN_INLINE_OUTPUT" },
			});
			db.update(narratorMessages)
				.set({ contentText: "FOREIGN_INLINE_BODY" })
				.where(eq(narratorMessages.id, secret.messageId))
				.run();
			const result =
				surface === "page"
					? await narratorService.getPretextDocumentPage(own.id, { limit: 20 })
					: await narratorService.getMessagesAfter(own.id, {
							parentLastMessageId: surface === "catch-up" ? boundary.messageId : parent.messageId,
							...(surface === "anchor"
								? { childAnchors: [{ parentToolUseId: parent.toolUseId, narratorId: foreign.id }] }
								: {}),
						});
			const output = JSON.stringify(result);
			for (const value of [
				foreign.id,
				secret.id,
				secret.messageId,
				"FOREIGN_INLINE_BODY",
				"FOREIGN_INLINE_INPUT",
				"FOREIGN_INLINE_OUTPUT",
			])
				expect(output).not.toContain(value);
		});

		test(`${surface} does not classify a foreign primary as a subagent activity owner`, async () => {
			const own = narrator();
			const foreign = narrator();
			const boundary = tool(own.id, "activity-boundary");
			const parent = tool(own.id, "reused-agent-parent", { toolName: "Agent" });
			db.update(narratorMessageRefs)
				.set({ seq: 1 })
				.where(eq(narratorMessageRefs.messageId, boundary.messageId))
				.run();
			db.update(narratorMessageRefs)
				.set({ seq: 2 })
				.where(eq(narratorMessageRefs.messageId, parent.messageId))
				.run();
			const secret = tool(foreign.id, "foreign-activity-tool", {
				parentToolUseId: parent.toolUseId,
				inputJson: { file_path: "/private/FOREIGN_ACTIVITY_PATH" },
			});
			const result =
				surface === "page"
					? await narratorService.getPretextDocumentPage(own.id, { limit: 20 })
					: await narratorService.getMessagesAfter(own.id, {
							parentLastMessageId: surface === "catch-up" ? boundary.messageId : parent.messageId,
							...(surface === "anchor"
								? { childAnchors: [{ parentToolUseId: parent.toolUseId }] }
								: {}),
						});
			const output = JSON.stringify(result);
			for (const value of [foreign.id, secret.id, secret.toolUseId, "FOREIGN_ACTIVITY_PATH"])
				expect(output).not.toContain(value);
		});
	}
});

describe("outbound aggregation positive scope and metadata budgets", () => {
	test("caller-referenced inline rows survive paging, shared prefixes and cursor catch-up", async () => {
		const own = narrator();
		const parent = tool(own.id, "visible-inline", { toolName: "Read" });
		const inline = tool(own.id, "visible-inline-tool", { parentToolUseId: parent.toolUseId });
		db.update(narratorMessageRefs)
			.set({ seq: 1 })
			.where(eq(narratorMessageRefs.messageId, parent.messageId))
			.run();
		db.update(narratorMessageRefs)
			.set({ seq: 2 })
			.where(eq(narratorMessageRefs.messageId, inline.messageId))
			.run();
		const foreign = narrator();
		tool(foreign.id, "foreign-inline", { parentToolUseId: parent.toolUseId });
		const fork = narrator(own.ownerUserId);
		share(parent.messageId, fork.id);
		share(inline.messageId, fork.id);
		const page = await narratorService.getPretextDocumentPage(fork.id, { limit: 20 });
		expect(JSON.stringify(page)).toContain(inline.messageId);
		expect(JSON.stringify(page)).not.toContain(foreign.id);
		const catchUp = await narratorService.getMessagesAfter(own.id, {
			parentLastMessageId: parent.messageId,
		});
		expect(catchUp.orphanChildren.map((row: { id: string }) => row.id)).toContain(inline.messageId);
		expect(JSON.stringify(catchUp)).not.toContain(foreign.id);
		removeRef(inline.messageId, fork.id);
		const revoked = await narratorService.getPretextDocumentPage(fork.id, { limit: 20 });
		expect(JSON.stringify(revoked)).not.toContain(inline.messageId);
	});

	test("real-origin activity remains bound to the correct child across parent COW", async () => {
		const own = narrator();
		const parent = tool(own.id, "real-aggregate-origin", { toolName: "Agent" });
		const realChild = child(own, parent);
		const realTool = tool(realChild.id, "real-child-activity", {
			parentToolUseId: parent.toolUseId,
			inputJson: { file_path: "/visible/child.ts" },
		});
		const foreign = narrator();
		const foreignParent = tool(foreign.id, parent.toolUseId, { toolName: "Agent" });
		const foreignChild = child(foreign, foreignParent);
		tool(foreignChild.id, "foreign-child-activity", {
			parentToolUseId: parent.toolUseId,
			inputJson: { file_path: "/private/foreign.ts" },
		});
		const fork = narrator(own.ownerUserId);
		share(parent.messageId, fork.id);
		const copiedId = await narratorService.copyOnWriteMessage(fork.id, parent.messageId);
		removeRef(parent.messageId, own.id);
		db.delete(narratorToolCalls).where(eq(narratorToolCalls.id, parent.id)).run();
		db.delete(narratorMessages).where(eq(narratorMessages.id, parent.messageId)).run();
		const page = await narratorService.getPretextDocumentPage(fork.id, { limit: 20 });
		const output = JSON.stringify(page);
		expect(output).toContain(realChild.id);
		expect(output).toContain(realTool.id);
		expect(output).toContain("/visible/child.ts");
		expect(output).not.toContain(foreignChild.id);
		expect(output).not.toContain("/private/foreign.ts");
		const catchUp = await narratorService.getMessagesAfter(fork.id, {
			parentLastMessageId: copiedId,
		});
		expect(JSON.stringify(catchUp)).toContain(realChild.id);
		removeRef(copiedId, fork.id);
		const revoked = await narratorService.getMessagesAfter(fork.id, {
			childAnchors: [{ parentToolUseId: parent.toolUseId }],
		});
		expect(JSON.stringify(revoked)).not.toContain(realChild.id);
	});

	for (const invalid of ["legacy", "primary-fork", "missing-child-ref", "wrong-parent"] as const) {
		test(`${invalid} never becomes an activity owner even when provider IDs match`, async () => {
			const own = narrator();
			const parent = tool(own.id, "unknown-origin", { toolName: "Agent" });
			const candidate = child(own, parent);
			const stored = tool(candidate.id, "unknown-child-summary", {
				parentToolUseId: parent.toolUseId,
				inputJson: { file_path: "/must-not-appear" },
			});
			if (invalid === "legacy")
				db.update(narrators)
					.set({ originToolCallId: null })
					.where(eq(narrators.id, candidate.id))
					.run();
			if (invalid === "primary-fork")
				db.update(narrators)
					.set({ type: "primary", variant: "primary" })
					.where(eq(narrators.id, candidate.id))
					.run();
			if (invalid === "missing-child-ref") removeRef(stored.messageId, candidate.id);
			if (invalid === "wrong-parent")
				db.update(narrators)
					.set({ parentNarratorId: narrator().id })
					.where(eq(narrators.id, candidate.id))
					.run();
			const page = await narratorService.getPretextDocumentPage(own.id, { limit: 20 });
			expect(JSON.stringify(page)).not.toContain(candidate.id);
			expect(JSON.stringify(page)).not.toContain("/must-not-appear");
		});
	}

	test("multiple visible parent calls sharing a provider ID cannot borrow a single group's owner", async () => {
		const own = narrator();
		const first = tool(own.id, "ambiguous-aggregate-parent", { toolName: "Agent" });
		const second = tool(own.id, first.toolUseId, { toolName: "Agent" });
		const childOne = child(own, first);
		const childTwo = child(own, second);
		tool(childOne.id, "first-summary", { parentToolUseId: first.toolUseId });
		tool(childTwo.id, "second-summary", { parentToolUseId: first.toolUseId });
		const page = await narratorService.getPretextDocumentPage(own.id, { limit: 1 });
		for (const id of [childOne.id, childTwo.id]) expect(JSON.stringify(page)).not.toContain(id);
	});

	test("multiple genuine child owners for one origin stay unknown, not last-row-wins", async () => {
		const own = narrator();
		const parent = tool(own.id, "duplicate-child-origin", { toolName: "Agent" });
		const one = child(own, parent);
		const two = child(own, parent);
		tool(one.id, "child-one", { parentToolUseId: parent.toolUseId });
		tool(two.id, "child-two", { parentToolUseId: parent.toolUseId });
		const page = await narratorService.getPretextDocumentPage(own.id, { limit: 20 });
		for (const id of [one.id, two.id]) expect(JSON.stringify(page)).not.toContain(id);
	});

	test("malformed foreign child input is never read by inline hydration", async () => {
		const own = narrator();
		const parent = tool(own.id, "malformed-foreign-inline-parent", { toolName: "Read" });
		const foreign = narrator();
		const secret = tool(foreign.id, "malformed-foreign-inline", {
			parentToolUseId: parent.toolUseId,
		});
		sqlite.run("UPDATE narrator_tool_calls SET input_json = ? WHERE id = ?", [
			"foreign invalid JSON",
			secret.id,
		]);
		const page = await narratorService.getPretextDocumentPage(own.id, { limit: 20 });
		expect(JSON.stringify(page)).not.toContain(secret.id);
		const catchUp = await narratorService.getMessagesAfter(own.id, {
			parentLastMessageId: parent.messageId,
			childAnchors: [{ parentToolUseId: parent.toolUseId }],
		});
		expect(JSON.stringify(catchUp)).not.toContain(secret.messageId);
	});

	for (const toolName of ["Read", "Agent"]) {
		for (const collision of ["parent", "child"]) {
			test(`501 foreign ${collision} collisions do not consume ${toolName} aggregation budget`, async () => {
				const own = narrator();
				const parent = tool(own.id, "collision-budget-parent", { toolName });
				const owner = toolName === "Agent" ? child(own, parent) : own;
				const visible = tool(owner.id, "visible-child", { parentToolUseId: parent.toolUseId });
				const foreign = narrator();
				const foreignOwner =
					toolName === "Agent" && collision === "child"
						? child(foreign, tool(foreign.id, parent.toolUseId, { toolName }))
						: foreign;
				db.transaction(() => {
					for (let index = 0; index < 501; index++)
						tool(foreignOwner.id, collision === "parent" ? parent.toolUseId : `foreign-${index}`, {
							toolName,
							...(collision === "child" ? { parentToolUseId: parent.toolUseId } : {}),
						});
				});
				const page = await narratorService.getPretextDocumentPage(own.id, { limit: 20 });
				const catchUp = await narratorService.getMessagesAfter(own.id, {
					parentLastMessageId: parent.messageId,
				});
				for (const result of [page, catchUp]) {
					expect(JSON.stringify(result)).toContain(visible.id);
					expect(JSON.stringify(result)).not.toContain(foreign.id);
					expect(JSON.stringify(result)).not.toContain(foreignOwner.id);
				}
			});
		}
	}

	for (const childMessageCounts of [[501], [260, 260]]) {
		test(`child transcripts of ${childMessageCounts.join(" + ")} messages use owner, not message budgets`, async () => {
			const own = narrator();
			const boundary = tool(own.id, "long-history-boundary");
			db.update(narratorMessageRefs)
				.set({ seq: 1 })
				.where(eq(narratorMessageRefs.messageId, boundary.messageId))
				.run();
			const children = childMessageCounts.map((count, childIndex) => {
				const parent = tool(own.id, `long-history-parent-${childIndex}`, { toolName: "Agent" });
				db.update(narratorMessageRefs)
					.set({ seq: childIndex + 2 })
					.where(eq(narratorMessageRefs.messageId, parent.messageId))
					.run();
				const owner = child(own, parent);
				db.transaction(() => {
					for (let index = 0; index < count; index++)
						tool(owner.id, `long-history-${childIndex}-${index}`, {
							parentToolUseId: parent.toolUseId,
						});
				});
				return owner;
			});
			const page = await narratorService.getPretextDocumentPage(own.id, {
				limit: children.length,
			});
			const catchUp = await narratorService.getMessagesAfter(own.id, {
				parentLastMessageId: boundary.messageId,
			});
			for (const result of [page, catchUp]) {
				const output = JSON.stringify(result);
				for (const owner of children) expect(output).toContain(owner.id);
				expect(output).toContain("latestToolCalls");
				// Only bounded activity summaries, never the child's full transcript.
				expect(output.length).toBeLessThan(50_000);
			}
		});
	}

	for (const source of ["parent", "inline-child"]) {
		test(`501 real ${source} rows still fail closed rather than proving uniqueness from a truncated group`, async () => {
			const own = narrator();
			const parent = tool(own.id, "real-budget-parent", { toolName: "Read" });
			const owner = own;
			db.transaction(() => {
				for (let index = 0; index < 501; index++)
					tool(owner.id, source === "parent" ? parent.toolUseId : `child-${index}`, {
						...(source !== "parent" ? { parentToolUseId: parent.toolUseId } : {}),
					});
			});
			const page = await narratorService.getPretextDocumentPage(own.id, { limit: 1 });
			expect(page.messages).toHaveLength(1);
			expect(page.messages[0]).toMatchObject({
				historyFallback: { reason: "budget" },
				contentJson: [],
				toolCalls: [],
				children: [],
			});
			expect(JSON.stringify(page)).not.toContain("allowed output");
			await expect(
				narratorService.getMessagesAfter(own.id, { parentLastMessageId: parent.messageId }),
			).rejects.toMatchObject({ code: "HISTORY_AGGREGATE_UNAVAILABLE" });
		});
	}

	test("COW validates retained original PK even when the original has a different provider ID", async () => {
		const own = narrator();
		const parent = tool(own.id, "cow-origin-validation", { toolName: "Agent" });
		const realChild = child(own, parent);
		tool(realChild.id, "cow-child-activity", { parentToolUseId: parent.toolUseId });
		const fork = narrator(own.ownerUserId);
		share(parent.messageId, fork.id);
		await narratorService.copyOnWriteMessage(fork.id, parent.messageId);
		expect(
			JSON.stringify(await narratorService.getPretextDocumentPage(fork.id, { limit: 20 })),
		).toContain(realChild.id);
		db.update(narratorToolCalls)
			.set({ toolUseId: "mismatched-origin-provider" })
			.where(eq(narratorToolCalls.id, parent.id))
			.run();
		expect(
			JSON.stringify(await narratorService.getPretextDocumentPage(fork.id, { limit: 20 })),
		).not.toContain(realChild.id);
	});

	test("activity evidence inherits the display cancellation signal and total deadline", async () => {
		const own = narrator();
		const parent = tool(own.id, "evidence-read-budget", { toolName: "Agent" });
		const realChild = child(own, parent);
		tool(realChild.id, "evidence-budget-child", { parentToolUseId: parent.toolUseId });
		const current = spyOn(subagentFileChanges, "getCurrentSubagentFileChangeOptions");
		const evidence = spyOn(subagentFileChanges, "getFileChangesBySubagent");
		const signal = new AbortController().signal;
		const before = Date.now();
		await narratorService.getPretextDocumentPage(own.id, { limit: 20, signal });
		expect(current).toHaveBeenCalled();
		const options = current.mock.calls[0]?.[2];
		expect(options?.signal).toBe(signal);
		expect(options?.deadlineAt).toBeGreaterThanOrEqual(before);
		expect(options?.deadlineAt).toBeLessThanOrEqual(Date.now() + 10_000);
		expect(evidence.mock.calls[0]?.[1]).toMatchObject(options ?? {});
	});

	test("revoking a parent ref during async activity aggregation prevents the response", async () => {
		const own = narrator();
		const parent = tool(own.id, "revoke-during-aggregate", { toolName: "Agent" });
		const realChild = child(own, parent);
		tool(realChild.id, "revoke-child", { parentToolUseId: parent.toolUseId });
		spyOn(subagentFileChanges, "getFileChangesBySubagent").mockImplementation(async () => {
			removeRef(parent.messageId, own.id);
			return new Map();
		});
		await expect(
			narratorService.getPretextDocumentPage(own.id, { limit: 20 }),
		).rejects.toMatchObject({ code: "HISTORY_AGGREGATE_UNAVAILABLE" });
	});

	test("revoking the last author ref during activity aggregation prevents the response", async () => {
		const own = narrator();
		const parent = tool(own.id, "revoke-author-during-aggregate", { toolName: "Agent" });
		const realChild = child(own, parent);
		const stored = tool(realChild.id, "revoke-author-child", { parentToolUseId: parent.toolUseId });
		// A foreign shared ref is not a replacement for the child's own author ref.
		share(stored.messageId, narrator().id);
		spyOn(subagentFileChanges, "getFileChangesBySubagent").mockImplementation(async () => {
			removeRef(stored.messageId, realChild.id);
			return new Map();
		});
		await expect(
			narratorService.getPretextDocumentPage(own.id, { limit: 1 }),
		).rejects.toMatchObject({ code: "HISTORY_AGGREGATE_UNAVAILABLE" });
	});

	test("501 genuine owners still exceed the entity budget and fail closed", async () => {
		const own = narrator();
		const parent = tool(own.id, "real-owner-budget", { toolName: "Agent" });
		db.transaction(() => {
			for (let index = 0; index < 501; index++) {
				const owner = child(own, parent);
				tool(owner.id, `owner-budget-${index}`, { parentToolUseId: parent.toolUseId });
			}
		});
		const page = await narratorService.getPretextDocumentPage(own.id, { limit: 1 });
		expect(page.messages).toHaveLength(1);
		expect(page.messages[0]).toMatchObject({
			id: parent.messageId,
			historyFallback: { reason: "budget" },
			contentJson: [],
			toolCalls: [],
			children: [],
		});
		expect(JSON.stringify(page)).not.toContain("subagentNarratorId");
		await expect(
			narratorService.getMessagesAfter(own.id, {
				parentLastMessageId: parent.messageId,
			}),
		).rejects.toMatchObject({ code: "HISTORY_AGGREGATE_UNAVAILABLE" });
	});

	test("conflicting provider IDs for a deleted COW origin cannot borrow an owner's proof", async () => {
		const own = narrator();
		const parent = tool(own.id, "cow-conflicting-provider", { toolName: "Agent" });
		const realChild = child(own, parent);
		tool(realChild.id, "cow-conflicting-activity", { parentToolUseId: parent.toolUseId });
		const fork = narrator(own.ownerUserId);
		share(parent.messageId, fork.id);
		await narratorService.copyOnWriteMessage(fork.id, parent.messageId);
		const conflicting = tool(fork.id, "different-cow-provider", { toolName: "Agent" });
		db.update(narratorToolCalls)
			.set({ executionOriginToolCallId: parent.id })
			.where(eq(narratorToolCalls.id, conflicting.id))
			.run();
		removeRef(parent.messageId, own.id);
		db.delete(narratorToolCalls).where(eq(narratorToolCalls.id, parent.id)).run();
		db.delete(narratorMessages).where(eq(narratorMessages.id, parent.messageId)).run();
		const page = await narratorService.getPretextDocumentPage(fork.id, { limit: 20 });
		expect(JSON.stringify(page)).not.toContain(realChild.id);
	});

	test("large authorized inline IO is size checked before hydration", async () => {
		const own = narrator();
		const parent = tool(own.id, "large-inline-parent", { toolName: "Read" });
		const inline = tool(own.id, "large-inline-tool", { parentToolUseId: parent.toolUseId });
		sqlite.run(
			"UPDATE narrator_tool_calls SET input_json = '\"' || printf('%.*c', ?, 'x') || '\"' WHERE id = ?",
			[4 * 1024 * 1024 + 1, inline.id],
		);
		const page = await narratorService.getPretextDocumentPage(own.id, { limit: 20 });
		expect(page.messages[0].children[0]).toMatchObject({ id: inline.messageId });
		expect(JSON.stringify(page)).toContain('"_truncated":true');
		expect(JSON.stringify(page).length).toBeLessThan(50_000);
	});

	test("owner lookup uses one scoped query and its origin index for many calls", async () => {
		const own = narrator();
		const parents = Array.from({ length: 12 }, (_, index) =>
			tool(own.id, `scoped-agent-${index}`, { toolName: "Agent" }),
		);
		const owner = child(own, parents[6]);
		const activity = tool(owner.id, "scoped-child-activity", {
			parentToolUseId: parents[6].toolUseId,
			inputJson: { file_path: "/visible/scoped.ts" },
		});
		const spy = spyOnSql(sqlite);
		let catchUp: unknown;
		try {
			catchUp = await narratorService.getMessagesAfter(own.id, {
				childAnchors: parents.map((parent) => ({ parentToolUseId: parent.toolUseId })),
			});
		} finally {
			spy.restore();
		}
		expect(JSON.stringify(catchUp)).toContain(owner.id);
		expect(JSON.stringify(catchUp)).toContain(activity.id);
		const asked = spy.asked.mock.calls.map(([query]) => query as string);
		const ownerQuery = asked.find((query) => query.includes("owner_scope"));
		expect(ownerQuery).toBeDefined();
		expect(ownerQuery).toContain("INDEXED BY idx_narrators_origin_tool_call");
		// The query has no `?` literals, so the placeholder count is its bind count.
		const params = Array.from({ length: (ownerQuery?.match(/\?/g) ?? []).length }, () => "x");
		const plan = sqlite
			.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${ownerQuery}`)
			.all(...params)
			.map((row) => row.detail)
			.join("\n");
		expect(plan).toContain("USING INDEX idx_narrators_origin_tool_call");
		expect(plan).not.toContain("MULTI-INDEX OR");
	});

	test("owner lookup keeps its read transactions deferred", async () => {
		const own = narrator();
		const parent = tool(own.id, "deferred-scope-parent", { toolName: "Agent" });
		const owner = child(own, parent);
		tool(owner.id, "deferred-child-activity", { parentToolUseId: parent.toolUseId });
		const original = sqlite.transaction.bind(sqlite) as unknown as (
			fn: () => unknown,
		) => Record<string, (...args: unknown[]) => unknown>;
		const behaviors: string[] = [];
		const spy = spyOn(sqlite, "transaction").mockImplementation(((fn: () => unknown) => {
			const tx = original(fn);
			const record =
				(name: string) =>
				(...args: unknown[]) => {
					behaviors.push(name);
					return tx[name](...args);
				};
			return Object.assign((...args: unknown[]) => record("default")(...args), {
				deferred: record("deferred"),
				immediate: record("immediate"),
				exclusive: record("exclusive"),
			});
		}) as never);
		try {
			await narratorService.getMessagesAfter(own.id, {
				childAnchors: [{ parentToolUseId: parent.toolUseId }],
			});
			await narratorService.getPretextDocumentPage(own.id, { limit: 20 });
		} finally {
			spy.mockRestore();
		}
		expect(behaviors.length).toBeGreaterThan(0);
		expect(behaviors).toContain("deferred");
		expect(behaviors).not.toContain("immediate");
	});
});

describe("tool detail references and durable child origins", () => {
	test("unique direct shared refs remain readable and removing the ref revokes access", async () => {
		const source = narrator();
		const fork = narrator(source.ownerUserId);
		const stored = tool(source.id, "direct-shared");
		await expect(
			narratorService.getToolCallDetail(fork.id, stored.toolUseId),
		).rejects.toBeInstanceOf(NotFoundError);
		share(stored.messageId, fork.id);
		expect((await narratorService.getToolCallDetail(fork.id, stored.toolUseId)).id).toBe(stored.id);
		removeRef(stored.messageId, fork.id);
		await expect(
			narratorService.getToolCallDetail(fork.id, stored.toolUseId),
		).rejects.toBeInstanceOf(NotFoundError);
		expect((await narratorService.getToolCallDetail(source.id, stored.toolUseId)).id).toBe(
			stored.id,
		);
	});

	test("a real child's durable origin grants parent and shared-prefix access", async () => {
		const parent = narrator();
		const parentCall = tool(parent.id, "origin-agent", { toolName: "Agent" });
		const childNarrator = child(parent, parentCall);
		const stored = tool(childNarrator.id, "real-child-tool", {
			parentToolUseId: parentCall.toolUseId,
		});
		const fork = narrator(parent.ownerUserId);
		share(parentCall.messageId, fork.id);
		expect((await narratorService.getToolCallDetail(parent.id, stored.toolUseId)).id).toBe(
			stored.id,
		);
		expect((await narratorService.getToolCallDetail(fork.id, stored.toolUseId)).id).toBe(stored.id);
		const response = await appFor(parent.ownerUserId).request(
			`/api/narrators/${fork.id}/tool-calls/${stored.toolUseId}`,
		);
		expect(response.status).toBe(200);
		expect((await response.json()).id).toBe(stored.id);
		removeRef(parentCall.messageId, fork.id);
		await expect(
			narratorService.getToolCallDetail(fork.id, stored.toolUseId),
		).rejects.toBeInstanceOf(NotFoundError);
	});

	test("a parent COW origin grants access after original deletion, but not after the copy ref is removed", async () => {
		const parent = narrator();
		const parentCall = tool(parent.id, "cow-origin-agent", { toolName: "Agent" });
		const childNarrator = child(parent, parentCall);
		const stored = tool(childNarrator.id, "cow-child-tool", {
			parentToolUseId: parentCall.toolUseId,
		});
		const fork = narrator(parent.ownerUserId);
		share(parentCall.messageId, fork.id);
		const copiedMessageId = await narratorService.copyOnWriteMessage(fork.id, parentCall.messageId);
		expect(copiedMessageId).not.toBe(parentCall.messageId);
		removeRef(parentCall.messageId, parent.id);
		db.delete(narratorToolCalls).where(eq(narratorToolCalls.id, parentCall.id)).run();
		db.delete(narratorMessages).where(eq(narratorMessages.id, parentCall.messageId)).run();
		expect((await narratorService.getToolCallDetail(fork.id, stored.toolUseId)).id).toBe(stored.id);
		await expect(
			readCommittedToolDetail(
				fork.id,
				stored.toolUseId,
				{},
				new AbortController().signal,
				async () => {
					removeRef(copiedMessageId, fork.id);
				},
			),
		).rejects.toBeInstanceOf(NotFoundError);
		await expect(
			narratorService.getToolCallDetail(fork.id, stored.toolUseId),
		).rejects.toBeInstanceOf(NotFoundError);
	});

	test("an orphaned child source ref cannot be replaced by somebody else's shared ref", async () => {
		const parent = narrator();
		const parentCall = tool(parent.id, "detached-origin", { toolName: "Agent" });
		const childNarrator = child(parent, parentCall);
		const stored = tool(childNarrator.id, "detached-child-tool", {
			parentToolUseId: parentCall.toolUseId,
		});
		const fork = narrator(parent.ownerUserId);
		share(stored.messageId, fork.id);
		removeRef(stored.messageId, childNarrator.id);
		await expect(
			narratorService.getToolCallDetail(parent.id, stored.toolUseId),
		).rejects.toBeInstanceOf(NotFoundError);
		expect((await narratorService.getToolCallDetail(fork.id, stored.toolUseId)).id).toBe(stored.id);
	});

	for (const invalid of [
		"ordinary fork",
		"missing origin",
		"other parent",
		"wrong origin",
		"legacy parent row",
		"wrong provider parent",
	] as const) {
		test(`${invalid} never authorizes child tool IO`, async () => {
			const own = narrator();
			const foreign = narrator();
			const parentCall = tool(own.id, "ambiguous-parent", { toolName: "Agent" });
			const otherCall = tool(foreign.id, parentCall.toolUseId, { toolName: "Agent" });
			const childNarrator = child(own, parentCall);
			const stored = tool(childNarrator.id, "untrusted-child-tool", {
				parentToolUseId: parentCall.toolUseId,
				inputJson: { secret: "do not disclose" },
			});
			if (invalid === "ordinary fork")
				db.update(narrators)
					.set({ type: "primary", variant: "primary" })
					.where(eq(narrators.id, childNarrator.id))
					.run();
			if (invalid === "missing origin")
				db.update(narrators)
					.set({ originToolCallId: null })
					.where(eq(narrators.id, childNarrator.id))
					.run();
			if (invalid === "other parent")
				db.update(narrators)
					.set({ parentNarratorId: foreign.id })
					.where(eq(narrators.id, childNarrator.id))
					.run();
			if (invalid === "wrong origin")
				db.update(narrators)
					.set({ parentNarratorId: foreign.id, originToolCallId: otherCall.id })
					.where(eq(narrators.id, childNarrator.id))
					.run();
			if (invalid === "legacy parent row")
				db.update(narratorToolCalls)
					.set({ executionIdentityVersion: 0 })
					.where(eq(narratorToolCalls.id, parentCall.id))
					.run();
			if (invalid === "wrong provider parent")
				db.update(narratorMessages)
					.set({ parentToolUseId: "wrong-provider-parent" })
					.where(eq(narratorMessages.id, stored.messageId))
					.run();
			const trace = traceToolReads();
			await expect(
				narratorService.getToolCallDetail(own.id, stored.toolUseId),
			).rejects.toBeInstanceOf(NotFoundError);
			expect(trace.payloadReads()).toHaveLength(0);
		});
	}
});

describe("tool detail unique selection and bounded payload reads", () => {
	test("two visible message rows require a true selector; the real route forwards both selectors", async () => {
		const own = narrator();
		const first = tool(own.id, "repeated-tool", { inputJson: { which: "first" } });
		const second = tool(own.id, "repeated-tool", { inputJson: { which: "second" } });
		const trace = traceToolReads();
		await expect(narratorService.getToolCallDetail(own.id, first.toolUseId)).rejects.toMatchObject({
			code: "TOOL_CALL_DETAIL_SELECTION_REQUIRED",
		});
		expect(trace.payloadReads()).toHaveLength(0);
		const app = appFor(own.ownerUserId);
		const ambiguous = await app.request(`/api/narrators/${own.id}/tool-calls/${first.toolUseId}`);
		expect(ambiguous.status).toBe(409);
		const body = await ambiguous.text();
		for (const id of [first.id, second.id, first.messageId, second.messageId])
			expect(body).not.toContain(id);
		for (const selector of [
			`toolCallId=${second.id}`,
			`messageId=${second.messageId}`,
			`toolCallId=${second.id}&messageId=${second.messageId}`,
		]) {
			const response = await app.request(
				`/api/narrators/${own.id}/tool-calls/${second.toolUseId}?${selector}`,
			);
			expect(response.status).toBe(200);
			expect((await response.json()).inputJson).toEqual({ which: "second" });
		}
		const mismatch = await app.request(
			`/api/narrators/${own.id}/tool-calls/${first.toolUseId}?toolCallId=${first.id}&messageId=${second.messageId}`,
		);
		expect(mismatch.status).toBe(404);
	});

	test("a message selector cannot choose between repeated rows within that message", async () => {
		const own = narrator();
		const first = tool(own.id, "same-message-repeat");
		const secondId = generateId();
		db.insert(narratorToolCalls)
			.values({
				id: secondId,
				messageId: first.messageId,
				narratorId: own.id,
				toolUseId: first.toolUseId,
				toolName: "Write",
				inputJson: { which: "second attempt" },
				status: "success",
				createdAt: now,
			})
			.run();
		await expect(
			narratorService.getToolCallDetail(own.id, first.toolUseId, { messageId: first.messageId }),
		).rejects.toMatchObject({ code: "TOOL_CALL_DETAIL_SELECTION_REQUIRED" });
		expect(
			(await narratorService.getToolCallDetail(own.id, first.toolUseId, { toolCallId: secondId }))
				.id,
		).toBe(secondId);
	});

	test("even an exact foreign PK or message selector is not permission to read it", async () => {
		const { own, secret } = forgedForeignTool();
		const trace = traceToolReads();
		for (const selector of [`toolCallId=${secret.id}`, `messageId=${secret.messageId}`]) {
			const response = await appFor(own.ownerUserId).request(
				`/api/narrators/${own.id}/tool-calls/${secret.toolUseId}?${selector}`,
			);
			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain("FOREIGN_INPUT_SECRET");
		}
		expect(trace.payloadReads()).toHaveLength(0);
	});

	test("unauthorized and malformed large tool bodies are never selected during candidate discovery", async () => {
		const own = narrator();
		const foreign = narrator();
		const secret = tool(foreign.id, "same-global-id", {
			outputJson: { secret: "x".repeat(256 * 1024) },
		});
		// A full candidate SELECT would parse this JSON and fail before reaching the
		// allowed row. Metadata-only resolution never reads this foreign payload.
		sqlite.run("UPDATE narrator_tool_calls SET input_json = ? WHERE id = ?", [
			"invalid foreign JSON",
			secret.id,
		]);
		const allowed = tool(own.id, secret.toolUseId, {
			inputJson: { complete: "y".repeat(128 * 1024) },
		});
		const trace = traceToolReads();
		const detail = await narratorService.getToolCallDetail(own.id, allowed.toolUseId);
		expect(detail.id).toBe(allowed.id);
		expect(detail.inputJson).toEqual({ complete: "y".repeat(128 * 1024) });
		expect(trace.payloadReads()).toHaveLength(1);
		expect(trace.payloadReads()[0]).toMatch(/where .*"id" = \?/);
		expect(
			trace.queries.some(
				(query) => query.includes('"tool_use_id" = ?') && query.includes("limit ?"),
			),
		).toBe(true);
	});

	test("a truncated metadata prefix cannot masquerade as a unique visible row", async () => {
		const own = narrator();
		const foreign = narrator();
		const allowed = tool(own.id, "metadata-budget");
		db.transaction(() => {
			for (let index = 0; index < 200; index++) tool(foreign.id, allowed.toolUseId);
		});
		const trace = traceToolReads();
		await expect(
			narratorService.getToolCallDetail(own.id, allowed.toolUseId),
		).rejects.toMatchObject({ code: "TOOL_CALL_DETAIL_SELECTION_REQUIRED" });
		expect(trace.payloadReads()).toHaveLength(0);
		expect(
			(
				await narratorService.getToolCallDetail(own.id, allowed.toolUseId, {
					toolCallId: allowed.id,
				})
			).id,
		).toBe(allowed.id);
		expect(trace.payloadReads()).toHaveLength(1);
	});

	test("the unique authorized payload is size checked before reading its large fields", async () => {
		const own = narrator();
		const allowed = tool(own.id, "oversized-detail");
		sqlite.run(
			"UPDATE narrator_tool_outputs SET output_json = '\"' || printf('%.*c', ?, 'x') || '\"' WHERE tool_call_id = ?",
			[32 * 1024 * 1024 + 1, allowed.id],
		);
		const trace = traceToolReads();
		await expect(
			narratorService.getToolCallDetail(own.id, allowed.toolUseId),
		).rejects.toMatchObject({ code: "TOOL_CALL_DETAIL_TOO_LARGE" });
		expect(trace.payloadReads()).toHaveLength(0);
		const response = await appFor(own.ownerUserId).request(
			`/api/narrators/${own.id}/tool-calls/${allowed.toolUseId}`,
		);
		expect(response.status).toBe(413);
		expect(trace.payloadReads()).toHaveLength(0);
	});

	test("route selectors are bounded and do not bypass the caller narrator ACL", async () => {
		const { own, foreign, secret } = forgedForeignTool();
		const app = appFor(own.ownerUserId);
		const inaccessible = await app.request(
			`/api/narrators/${foreign.id}/tool-calls/${secret.toolUseId}?toolCallId=${secret.id}`,
		);
		expect(inaccessible.status).toBe(404);
		for (const selector of ["toolCallId=", `messageId=${"x".repeat(129)}`]) {
			const response = await app.request(
				`/api/narrators/${own.id}/tool-calls/${secret.toolUseId}?${selector}`,
			);
			expect(response.status).toBe(400);
		}
	});
});

describe("committed tool detail reads", () => {
	test("returns a multi-frame tool payload unchanged without selecting it on the caller connection", async () => {
		const own = narrator();
		const outputJson = { text: "🙂界".repeat(25_000) };
		const stored = tool(own.id, "multi-frame-output", { outputJson });
		const trace = traceToolReads();
		const response = await appFor(own.ownerUserId).request(
			`/api/narrators/${own.id}/tool-calls/${stored.toolUseId}`,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ id: stored.id, outputJson });
		expect(trace.payloadReads()).toHaveLength(0);
	});

	test("preserves the response shape and never loads cleared input on the main thread", async () => {
		const own = narrator();
		const stored = tool(own.id, "redacted", { outputJson: clearedToolOutput(now) });
		sqlite.run("UPDATE narrator_tool_calls SET input_json = 'malformed' WHERE id = ?", [stored.id]);
		const expected = await narratorService.getToolCallDetail(own.id, stored.toolUseId);
		const trace = traceToolReads();
		const response = await appFor(own.ownerUserId).request(
			`/api/narrators/${own.id}/tool-calls/${stored.toolUseId}`,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(JSON.parse(JSON.stringify(expected)));
		expect(expected.inputJson).toBeNull();
		expect(trace.payloadReads()).toHaveLength(0);
	});

	test("rejects a snapshot when retention clears the tool payload before delivery", async () => {
		const own = narrator();
		const stored = tool(own.id, "changed-detail");
		await expect(
			readCommittedToolDetail(
				own.id,
				stored.toolUseId,
				{},
				new AbortController().signal,
				async () => {
					db.update(narratorToolCalls)
						.set({ inputJson: null, outputCleared: true })
						.where(eq(narratorToolCalls.id, stored.id))
						.run();
					setStoredToolOutput(sqlite, stored.id, JSON.stringify(clearedToolOutput(now)));
				},
			),
		).rejects.toBeInstanceOf(NotFoundError);
	});

	test("the route rechecks narrator ACL after the Worker returns", async () => {
		const own = narrator();
		const other = user();
		const stored = tool(own.id, "acl-changed-detail");
		const read = readPool.runTrackedPooledStreamTask;
		spyOn(readPool, "runTrackedPooledStreamTask").mockImplementation(
			<T>(...args: Parameters<typeof read>) => {
				const handle = read<T>(...args);
				return {
					...handle,
					result: handle.result.then((snapshot) => {
						db.update(narrators).set({ ownerUserId: other }).where(eq(narrators.id, own.id)).run();
						return snapshot;
					}),
				};
			},
		);
		const response = await appFor(own.ownerUserId).request(
			`/api/narrators/${own.id}/tool-calls/${stored.toolUseId}`,
		);
		expect(response.status).toBe(404);
		expect(await response.text()).not.toContain("allowed output");
	});

	test("worker creation, execution, and timeout failures propagate without loading payloads inline", async () => {
		const own = narrator();
		const stored = tool(own.id, "worker-failure");
		const trace = traceToolReads();
		const worker = spyOn(readPool, "runTrackedPooledStreamTask");
		const authorize = mock(async () => {});
		for (const error of [
			new readPool.WorkersUnavailableError("creation_failed"),
			new readPool.DbReadTaskExecutionError("execution failed"),
			new readPool.DbReadTaskTimeoutError("timed out"),
		]) {
			worker.mockReturnValueOnce({ result: Promise.reject(error), released: Promise.resolve() });
			const signal = new AbortController().signal;
			await expect(
				readCommittedToolDetail(own.id, stored.toolUseId, {}, signal, authorize),
			).rejects.toBe(error);
			expect(worker.mock.lastCall?.[2]?.signal).toBe(signal);
		}
		expect(authorize).not.toHaveBeenCalled();
		expect(trace.payloadReads()).toHaveLength(0);
	});

	test("a disabled Worker does not fall back to a main-thread detail read", async () => {
		const own = narrator();
		const stored = tool(own.id, "worker-disabled");
		const trace = traceToolReads();
		const previous = process.env.NARRAFORK_DB_WORKER;
		process.env.NARRAFORK_DB_WORKER = "off";
		try {
			await expect(
				readCommittedToolDetail(
					own.id,
					stored.toolUseId,
					{},
					new AbortController().signal,
					async () => {},
				),
			).rejects.toMatchObject({ reason: "disabled_by_env" });
			expect(trace.payloadReads()).toHaveLength(0);
		} finally {
			if (previous === undefined) delete process.env.NARRAFORK_DB_WORKER;
			else process.env.NARRAFORK_DB_WORKER = previous;
		}
	});

	test("cancellation before delivery discards the snapshot without loading payloads inline", async () => {
		const own = narrator();
		const stored = tool(own.id, "cancelled-detail");
		const trace = traceToolReads();
		const controller = new AbortController();
		const cancelReason = new Error("request cancelled");
		await expect(
			readCommittedToolDetail(own.id, stored.toolUseId, {}, controller.signal, async () => {
				controller.abort(cancelReason);
			}),
		).rejects.toBe(cancelReason);
		expect(trace.payloadReads()).toHaveLength(0);
	});
});

afterEach(() => {
	mock.restore();
	if (createdNarrators.length > 0) {
		db.update(narrators)
			.set({ parentNarratorId: null, forkMessageId: null })
			.where(inArray(narrators.id, createdNarrators))
			.run();
		db.delete(narratorMessageRefs)
			.where(inArray(narratorMessageRefs.narratorId, createdNarrators))
			.run();
		db.delete(narratorToolCalls)
			.where(inArray(narratorToolCalls.narratorId, createdNarrators))
			.run();
		db.delete(narratorMessages).where(inArray(narratorMessages.narratorId, createdNarrators)).run();
		db.delete(narrators)
			.where(inArray(narrators.id, createdNarrators.splice(0)))
			.run();
	}
	if (createdUsers.length > 0)
		db.delete(users)
			.where(inArray(users.id, createdUsers.splice(0)))
			.run();
});

describe("tool detail rejects forged child-shaped foreign history", () => {
	test("service does not authorize another user's primary via a reused parent provider ID", async () => {
		const { own, secret } = forgedForeignTool();
		await expect(
			narratorService.getToolCallDetail(own.id, secret.toolUseId),
		).rejects.toBeInstanceOf(NotFoundError);
	});

	test("real route neither returns foreign input/output nor exposes foreign identifiers", async () => {
		const { own, foreign, secret } = forgedForeignTool();
		const response = await appFor(own.ownerUserId).request(
			`/api/narrators/${own.id}/tool-calls/${secret.toolUseId}`,
		);
		expect(response.status).toBe(404);
		const body = await response.text();
		for (const value of [
			"FOREIGN_INPUT_SECRET",
			"FOREIGN_OUTPUT_SECRET",
			secret.id,
			secret.messageId,
			foreign.id,
		])
			expect(body).not.toContain(value);
	});
});
