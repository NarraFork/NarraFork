import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../../../db";
import {
	aclGrants,
	backgroundTasks,
	narratorBufferedMessages,
	narratorCommunicationNodes,
	narratorCommunicationPeers,
	narratorMessageRefs,
	narrators,
	users,
} from "../../../../db/schema";
import { backgroundTaskService } from "../../../../services/background-task-service";
import {
	contextAskService,
	ContextBriefTimeoutError,
} from "../../../../services/context-ask-service";
import {
	CONTEXT_BRIEF_COMMAND_PREFIX,
	CONTEXT_BRIEF_RESTART_NOTICE,
} from "../../../../services/context-brief-constants";
import {
	ensureCommunicationNodeTx,
	insertCommunicationPeerTx,
	mutateCommunication,
} from "../../../../services/narrator-communication";
import { delegationRegistration } from "../../../validators/runtime-registration";
import type { ToolContext } from "../../types";
import { contextBriefTool } from "../context-ask";

const suffix = Date.now().toString(36);
const parentId = `context-parent-${suffix}`;
const childId = `context-child-${suffix}`;
const grandchildId = `context-grandchild-${suffix}`;
const siblingId = `context-sibling-${suffix}`;
const outsideParentId = `context-outside-parent-${suffix}`;
const outsideChildId = `context-outside-child-${suffix}`;
const forkedPrimaryId = `context-forked-primary-${suffix}`;
const foreignPeerId = `context-foreign-peer-${suffix}`;
const ownerId = `context-owner-${suffix}`;
const otherUserId = `context-other-${suffix}`;
const narratorIds = [
	parentId,
	childId,
	grandchildId,
	siblingId,
	outsideParentId,
	outsideChildId,
	forkedPrimaryId,
	foreignPeerId,
];
const originalAsk = contextAskService.ask;
const originalStartAsync = contextAskService.startAsync;

/** Relations a delegation stores when it is created. */
function delegated(parent: string, pool = "general") {
	return {
		policySourceNarratorId: parent,
		runtimeRegistrationJson: delegationRegistration(parent, pool),
	};
}

function makeCtx(narratorId: string, parentNarratorId?: string): ToolContext {
	return {
		narratorId,
		parentNarratorId,
		cwd: process.cwd(),
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" as const }),
	};
}

beforeAll(async () => {
	const now = new Date().toISOString();
	await db.insert(users).values([
		{ id: ownerId, username: ownerId, passwordHash: "unused", role: "user", createdAt: now },
		{
			id: otherUserId,
			username: otherUserId,
			passwordHash: "unused",
			role: "user",
			createdAt: now,
		},
	]);
	const rows: Array<typeof narrators.$inferInsert> = [
		{
			id: parentId,
			title: "Context parent",
			type: "primary",
			variant: "primary",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: childId,
			title: "Context child",
			type: "subagent",
			variant: "subagent:worker",
			parentNarratorId: parentId,
			...delegated(parentId, "worker"),
			createdAt: now,
			updatedAt: now,
		},
		{
			id: grandchildId,
			title: "Context grandchild",
			type: "subagent",
			variant: "subagent:explore",
			parentNarratorId: childId,
			...delegated(childId, "explore"),
			createdAt: now,
			updatedAt: now,
		},
		{
			id: siblingId,
			title: "Context sibling",
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: parentId,
			...delegated(parentId),
			createdAt: now,
			updatedAt: now,
		},
		{
			id: outsideParentId,
			title: "Outside parent",
			type: "primary",
			variant: "primary",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: outsideChildId,
			title: "Outside child",
			type: "subagent",
			variant: "subagent:explore",
			parentNarratorId: outsideParentId,
			...delegated(outsideParentId, "explore"),
			createdAt: now,
			updatedAt: now,
		},
		{
			id: forkedPrimaryId,
			title: "Forked primary",
			type: "primary",
			variant: "primary",
			parentNarratorId: outsideParentId,
			createdAt: now,
			updatedAt: now,
		},
		{
			id: foreignPeerId,
			title: "Foreign peer",
			type: "primary",
			variant: "primary",
			ownerUserId: otherUserId,
			createdAt: now,
			updatedAt: now,
		},
	];
	await db.insert(narrators).values(
		rows.map((row): typeof narrators.$inferInsert => ({
			ownerUserId: ownerId,
			visibility: "private",
			// Subagents are judged by their root primary's ACL.
			...(row.type === "subagent"
				? { aclRootNarratorId: row.id === outsideChildId ? outsideParentId : parentId }
				: {}),
			...row,
		})),
	);
	// The communication forest a delegation creates: subagents hang under their delegator.
	for (const row of rows) {
		const delegator = row.type === "subagent" ? (row.parentNarratorId ?? null) : null;
		ensureCommunicationNodeTx(db, row.id, delegator);
	}
});

afterEach(() => {
	contextAskService.ask = originalAsk;
	contextAskService.startAsync = originalStartAsync;
	mock.restore();
});

afterAll(async () => {
	await db.delete(aclGrants).where(eq(aclGrants.scopeId, foreignPeerId));
	await db
		.delete(narratorCommunicationPeers)
		.where(inArray(narratorCommunicationPeers.endpointLo, narratorIds));
	await db
		.delete(narratorCommunicationNodes)
		.where(inArray(narratorCommunicationNodes.narratorId, narratorIds));
	await db
		.delete(narratorBufferedMessages)
		.where(inArray(narratorBufferedMessages.narratorId, narratorIds));
	await db.delete(backgroundTasks).where(inArray(backgroundTasks.parentNarratorId, narratorIds));
	await db.delete(narrators).where(inArray(narrators.id, narratorIds));
	await db.delete(users).where(inArray(users.id, [ownerId, otherUserId]));
});

describe("ContextBrief tool", () => {
	test("starts an async brief for an accessible child without modifying the target history", async () => {
		const refsBefore = await db
			.select({ id: narratorMessageRefs.id })
			.from(narratorMessageRefs)
			.where(inArray(narratorMessageRefs.narratorId, [childId]));
		const startAsyncMock = mock(async (input) => ({
			taskId: "brief_test1",
			alias: "contextbrief-context-child",
			target: input.target,
			targetLabel: input.targetLabel,
			questions: input.questions ?? [],
			status: "running" as const,
		}));
		contextAskService.startAsync = startAsyncMock;

		const result = await contextBriefTool.execute(
			{ id: childId, questions: ["Which files changed?"] },
			makeCtx(parentId),
		);
		const refsAfter = await db
			.select({ id: narratorMessageRefs.id })
			.from(narratorMessageRefs)
			.where(inArray(narratorMessageRefs.narratorId, [childId]));

		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("ContextBrief started for Context child");
		expect(result.output).toContain("contextbrief-context-child");
		expect(result.output).toContain("mailbox");
		expect(result.metadata).toMatchObject({
			kind: "context_brief",
			status: "running",
			taskId: "brief_test1",
			taskAlias: "contextbrief-context-child",
			target: { id: childId },
			questions: ["Which files changed?"],
		});
		expect(refsAfter).toEqual(refsBefore);
		expect(startAsyncMock).toHaveBeenCalledWith(
			expect.objectContaining({
				callerNarratorId: parentId,
				target: expect.objectContaining({ id: childId }),
			}),
		);
	});

	test("allows a subagent to brief its parent/primary narrator via parent, main, @parent, @main, and exact ID", async () => {
		const targets: string[] = [];
		contextAskService.startAsync = mock(async (input) => {
			targets.push(input.target.id);
			return {
				taskId: `brief_${targets.length}`,
				alias: `brief-${targets.length}`,
				target: input.target,
				targetLabel: input.targetLabel,
				questions: input.questions ?? [],
				status: "running" as const,
			};
		});

		for (const selector of ["parent", "main", "@parent", "@main", parentId, "Context parent"]) {
			const res = await contextBriefTool.execute({ id: selector }, makeCtx(childId, parentId));
			expect(res.isError).toBeFalsy();
		}
		expect(targets).toEqual([parentId, parentId, parentId, parentId, parentId, parentId]);

		// Level-2 helper: "parent" resolves to immediate parent (childId), "main" resolves to root primary (parentId).
		targets.length = 0;
		const helperParent = await contextBriefTool.execute(
			{ id: "parent" },
			makeCtx(grandchildId, childId),
		);
		const helperMain = await contextBriefTool.execute(
			{ id: "main" },
			makeCtx(grandchildId, childId),
		);
		expect(helperParent.isError).toBeFalsy();
		expect(helperMain.isError).toBeFalsy();
		expect(targets).toEqual([childId, parentId]);

		// Primary narrator has no parent session to brief.
		const primaryParent = await contextBriefTool.execute({ id: "parent" }, makeCtx(parentId));
		expect(primaryParent.isError).toBe(true);
		expect(primaryParent.output).toContain("no parent session");
	});

	test("allows a subagent to brief a sibling but rejects self and cross-team targets without leaking titles", async () => {
		contextAskService.startAsync = mock(async (input) => ({
			taskId: "brief_sib",
			alias: "brief-sib",
			target: input.target,
			targetLabel: input.targetLabel,
			questions: input.questions ?? [],
			status: "running" as const,
		}));

		const sibling = await contextBriefTool.execute({ id: childId }, makeCtx(siblingId, parentId));
		expect(sibling.isError).toBeFalsy();

		const self = await contextBriefTool.execute({ id: siblingId }, makeCtx(siblingId, parentId));
		expect(self.isError).toBe(true);
		expect(self.output).toContain("cannot brief their own context");

		const outside = await contextBriefTool.execute({ id: outsideChildId }, makeCtx(parentId));
		const missing = await contextBriefTool.execute({ id: "nonexistent-id" }, makeCtx(parentId));
		expect(outside.isError).toBe(true);
		// A foreign exact id is the same reply as a missing session, with no title.
		expect(outside.output).toBe(
			String(missing.output).replaceAll("nonexistent-id", outsideChildId),
		);
		expect(outside.output).not.toContain("Outside child");

		// A forked primary narrator stores its origin in parentNarratorId, not as a delegation.
		// It must not gain implicit ContextBrief access to its fork origin.
		const forkToOrigin = await contextBriefTool.execute(
			{ id: outsideParentId },
			makeCtx(forkedPrimaryId),
		);
		expect(forkToOrigin.isError).toBe(true);
		expect(forkToOrigin.output).not.toContain("Outside parent");
	});

	test("a subagent split out of the communication group cannot brief its former parent or ancestors", async () => {
		const targets: string[] = [];
		contextAskService.startAsync = mock(async (input) => {
			targets.push(input.target.id);
			return {
				taskId: `brief_split_${targets.length}`,
				alias: `brief-split-${targets.length}`,
				target: input.target,
				targetLabel: input.targetLabel,
				questions: input.questions ?? [],
				status: "running" as const,
			};
		});
		const principal = { userId: ownerId, isAdmin: false };
		const childNode = await db
			.select({ version: narratorCommunicationNodes.version })
			.from(narratorCommunicationNodes)
			.where(eq(narratorCommunicationNodes.narratorId, childId))
			.get();
		await mutateCommunication(childId, principal, {
			kind: "split",
			version: childNode?.version ?? 1,
		});
		try {
			const missing = await contextBriefTool.execute(
				{ id: "nonexistent-id" },
				makeCtx(childId, parentId),
			);
			for (const selector of ["parent", "main", "@parent", parentId, "Context parent"]) {
				const res = await contextBriefTool.execute({ id: selector }, makeCtx(childId, parentId));
				expect(res.isError).toBe(true);
				expect(res.output).toBe(String(missing.output).replaceAll("nonexistent-id", selector));
			}
			// The grandchild moved with the split subtree: its "main" ancestor is out of reach,
			// while its direct parent (the split root) still is.
			const helperMain = await contextBriefTool.execute(
				{ id: "main" },
				makeCtx(grandchildId, childId),
			);
			expect(helperMain.isError).toBe(true);
			const helperParent = await contextBriefTool.execute(
				{ id: "parent" },
				makeCtx(grandchildId, childId),
			);
			expect(helperParent.isError).toBeFalsy();
			// The former parent cannot brief the split subagent either.
			const fromParent = await contextBriefTool.execute({ id: childId }, makeCtx(parentId));
			expect(fromParent.isError).toBe(true);
			expect(targets).toEqual([childId]);
		} finally {
			const node = await db
				.select({ version: narratorCommunicationNodes.version })
				.from(narratorCommunicationNodes)
				.where(eq(narratorCommunicationNodes.narratorId, childId))
				.get();
			await mutateCommunication(childId, principal, {
				kind: "restore",
				version: node?.version ?? 2,
			});
		}
		const restored = await contextBriefTool.execute({ id: "parent" }, makeCtx(childId, parentId));
		expect(restored.isError).toBeFalsy();
	});

	test("an explicit peer is readable only while the caller's user holds read on it", async () => {
		contextAskService.startAsync = mock(async (input) => ({
			taskId: "brief_peer",
			alias: "brief-peer",
			target: input.target,
			targetLabel: input.targetLabel,
			questions: input.questions ?? [],
			status: "running" as const,
		}));
		insertCommunicationPeerTx(db, parentId, foreignPeerId, { userId: ownerId, source: "manual" });
		const grantId = `context-grant-${suffix}`;
		await db.insert(aclGrants).values({
			id: grantId,
			principalType: "user",
			principalId: ownerId,
			scopeType: "narrator",
			scopeId: foreignPeerId,
			capability: "read",
			createdAt: new Date().toISOString(),
		});
		const granted = await contextBriefTool.execute({ id: foreignPeerId }, makeCtx(parentId));
		expect(granted.isError).toBeFalsy();

		await db.delete(aclGrants).where(eq(aclGrants.id, grantId));
		const revoked = await contextBriefTool.execute({ id: foreignPeerId }, makeCtx(parentId));
		const missing = await contextBriefTool.execute({ id: "nonexistent-id" }, makeCtx(parentId));
		expect(revoked.isError).toBe(true);
		expect(revoked.output).toBe(String(missing.output).replaceAll("nonexistent-id", foreignPeerId));
		expect(revoked.output).not.toContain("Foreign peer");
	});

	test("delivers completed async brief result to the caller mailbox as a task_notice and supports Stop cancellation", async () => {
		contextAskService.ask = mock(async (input) => ({
			answer: "The child changed server/a.ts.",
			target: { id: input.targetNarratorId, title: "Context child", status: "working" },
			questions: input.questions ?? [],
			messageCount: 3,
			hasMore: false,
			sourceBytes: 128,
			sourceTruncated: false,
			toolCallsTruncated: false,
			chunkCount: 1,
			executionMode: "primary_cached" as const,
		}));

		const started = await contextBriefTool.execute(
			{ id: childId, questions: ["Which files changed?"] },
			makeCtx(parentId),
		);
		expect(started.isError).toBeFalsy();
		const taskId = (started.metadata as { taskId: string }).taskId;
		const taskAlias = (started.metadata as { taskAlias: string }).taskAlias;

		// Wait briefly for the background brief promise to publish to the mailbox.
		let row = await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)).get();
		for (let i = 0; i < 40 && row?.status === "running"; i++) {
			await Bun.sleep(15);
			row = await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)).get();
		}
		expect(row?.status).toBe("completed");
		expect(row?.output).toContain("The child changed server/a.ts.");

		let notices = await db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.narratorId, parentId));
		for (let i = 0; i < 40 && notices.length === 0; i++) {
			await Bun.sleep(15);
			notices = await db
				.select()
				.from(narratorBufferedMessages)
				.where(eq(narratorBufferedMessages.narratorId, parentId));
		}
		expect(
			notices.some(
				(n) =>
					n.kind === "task_notice" &&
					(n.text.includes("server/a.ts") || n.text.includes(taskAlias)),
			),
		).toBe(true);

		// Verify Stop / cancel aborts an in-flight brief cleanly.
		let abortedInFlight = false;
		contextAskService.ask = mock(async (input) => {
			await new Promise<void>((_, reject) => {
				input.signal?.addEventListener(
					"abort",
					() => {
						abortedInFlight = true;
						reject(new DOMException("aborted", "AbortError"));
					},
					{ once: true },
				);
			});
			throw new Error("unreachable");
		});
		const slow = await contextBriefTool.execute({ id: childId }, makeCtx(parentId));
		const slowTaskId = (slow.metadata as { taskId: string }).taskId;
		await backgroundTaskService.cancel(slowTaskId);
		expect(abortedInFlight).toBe(true);
	});

	test("marks a brief that ran out of its budget as timed out, not failed", async () => {
		contextAskService.ask = mock(async () => {
			throw new ContextBriefTimeoutError(180_000);
		});
		const started = await contextBriefTool.execute({ id: childId }, makeCtx(parentId));
		expect(started.isError).toBeFalsy();
		const taskId = (started.metadata as { taskId: string }).taskId;
		let row = await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)).get();
		for (let i = 0; i < 40 && row?.status === "running"; i++) {
			await Bun.sleep(15);
			row = await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)).get();
		}
		expect(row?.status).toBe("timeout");
		expect(row?.output ?? "").toContain("timed out after 180s");
	});

	test("a brief interrupted by a restart gets a read-only notice instead of the generic one", async () => {
		const taskId = `brief_restart_${suffix}`;
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId: parentId,
			command: `${CONTEXT_BRIEF_COMMAND_PREFIX} Context child`,
			title: "ContextBrief: Context child",
			principal: { userId: ownerId },
		});
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		const row = await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)).get();
		expect(row?.status).toBe("failed");
		expect(row?.output).toBe(CONTEXT_BRIEF_RESTART_NOTICE);
	});
});
