/** Exercise the Outline services against SQLite, without an Agent call or a running narrator. */
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { outlineCommits } from "../../db/schema";
import { getRuntimeRegistration } from "../narrator-runtime-registration";
import {
	attachDelegatedReport,
	delegateOutlineTask,
	delegationStarted,
	OUTLINE_DELEGATION_ACTOR,
	OUTLINE_REPORT_ACTOR,
	prepareOutlineDelegation,
	reportBlockId,
	startingDelegationCount,
	undoOutlineDelegation,
} from "../outline/delegation";
import { OutlineTaskClaimedError } from "../outline/errors";
import { OUTLINE_TASK_IDLE_LEASE_MS, OUTLINE_TASK_LEASE } from "../outline/model";
import { outlineStore } from "../outline/store";
import {
	findContinuationCandidates,
	idleOutlineTaskClaims,
	renewOutlineTaskLeases,
} from "../outline/tasks";
import { writeOutline } from "../outline/write";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";
import {
	blockOf,
	claimOf,
	enableOutlineForTests,
	expireLease,
	holderRow,
	REPORT,
	rootSession,
	seedTask,
	treeUnder,
	user,
	write,
} from "./outline-delegation.fixture";

enableOutlineForTests();

async function sample(status: "todo" | "doing" = "todo") {
	const owner = await user();
	const root = await rootSession(owner);
	const sub = await holderRow(root);
	const { space, task, step } = await seedTask(root, owner);
	if (status === "doing") {
		await write(space.id, root, owner, [
			{ op: "setTask", block: { id: task.blockId }, task: { status } },
		]);
	}
	const delegation = await prepareOutlineDelegation({
		narratorId: root,
		userId: owner,
		task: task.address,
	});
	const input = {
		delegation,
		subagentId: sub,
		toolCallId: "outline-call",
		userId: owner,
		locale: "en" as const,
	};
	return { owner, root, sub, space, task, step, input };
}

describe("Outline delegation commits", () => {
	test.each(["done", "cancelled", "reassigned", "claimed"] as const)(
		"a task %s after preparation is not delegated",
		async (change) => {
			const { owner, root, sub, space, task, input } = await sample();
			const other = await rootSession(owner, { title: "Other session" });
			const block = { id: task.blockId };
			if (change === "claimed") {
				await write(space.id, other, owner, [{ op: "setTask", block, task: { status: "doing" } }]);
			} else {
				await writeOutline({
					spaceId: space.id,
					responsibleUserId: owner,
					actor: change === "done" ? { kind: "agent", id: root } : { kind: "human", id: owner },
					ops: [
						{
							op: "setTask",
							block,
							task: change === "reassigned" ? { assignee: "human:x" } : { status: change },
						},
					],
				});
			}
			const before = await blockOf(task.blockId);
			const claim = await claimOf(task.blockId);
			expect(await captureWorkerRejectionThrower(delegateOutlineTask(input))).toThrow(
				change === "claimed" ? "Other session" : "changed while it was being delegated",
			);
			expect(await blockOf(task.blockId)).toEqual(before);
			expect(await claimOf(task.blockId)).toEqual(claim);
			expect((await getRuntimeRegistration(sub))?.delegatedTask).toBeUndefined();
			expect(startingDelegationCount()).toBe(0);
		},
	);

	test("a second preparation excludes an in-flight claim and a stale commit cannot steal it", async () => {
		const { owner, root, sub, task, input } = await sample();
		const other = await holderRow(root);
		await delegateOutlineTask(input);
		try {
			expect(startingDelegationCount()).toBe(1);
			const preparationError = await captureWorkerRejectionThrower(
				prepareOutlineDelegation({ narratorId: root, userId: owner, task: task.address }),
			);
			expect(preparationError).toThrow("which is still running");
			const commitError = await captureWorkerRejectionThrower(
				delegateOutlineTask({ ...input, subagentId: other }),
			);
			expect(commitError).toThrow("another Agent call of this session");
			expect(await claimOf(task.blockId)).toMatchObject({ holderNarratorId: sub, epoch: 1 });
		} finally {
			delegationStarted(sub);
		}
		expect(startingDelegationCount()).toBe(0);
		const next = await prepareOutlineDelegation({
			narratorId: root,
			userId: owner,
			task: task.address,
		});
		expect(next.epoch).toBe(2);
	});

	test.each(["unchanged", "edited", "finished", "taken", "already doing"] as const)(
		"undo preserves intervening changes: %s",
		async (change) => {
			const { owner, root, sub, space, task, input } = await sample(
				change === "already doing" ? "doing" : "todo",
			);
			const delegated = await delegateOutlineTask(input);
			const block = { id: task.blockId };
			const person = (status: "todo" | "doing" | "done") =>
				writeOutline({
					spaceId: space.id,
					responsibleUserId: owner,
					actor: { kind: "human", id: owner },
					ops: [{ op: "setTask", block, task: { status } }],
				});
			try {
				if (change === "finished") await person("done");
				if (change === "taken") {
					await person("todo");
					await person("doing");
				}
				if (change === "edited")
					await write(space.id, root, owner, [{ op: "update", block, content: "Edited title" }]);
				await undoOutlineDelegation({ ...input, delegated });
				expect(startingDelegationCount()).toBe(0);
			} finally {
				delegationStarted(sub);
			}
			const saved = await blockOf(task.blockId);
			const claim = await claimOf(task.blockId);
			if (change === "already doing") {
				expect(saved.taskJson?.status).toBe("doing");
				expect(claim).toMatchObject({ holderNarratorId: root, epoch: 2 });
				expect(Date.parse(claim?.expiresAt as string) - Date.now()).toBeGreaterThan(
					OUTLINE_TASK_IDLE_LEASE_MS - 60_000,
				);
			} else if (change === "taken") {
				expect(saved.taskJson?.status).toBe("doing");
				expect(claim).toMatchObject({ holderUserId: owner, epoch: 2 });
			} else if (change === "finished") {
				expect(saved.taskJson?.status).toBe("done");
			} else {
				expect(saved.taskJson?.status).toBe("todo");
				expect(claim).toMatchObject({
					holderNarratorId: null,
					lastHolderNarratorId: sub,
					epoch: 1,
				});
				if (change === "edited") expect(saved.content).toBe("Edited title");
			}
		},
	);
});

describe("Outline reports for recorded delegations", () => {
	test("a current report is attached once per run; the task stays in progress until explicitly finished", async () => {
		const { owner, root, sub, space, task, step, input } = await sample();
		const { registration } = await delegateOutlineTask(input);
		delegationStarted(sub);
		expect((await getRuntimeRegistration(sub))?.delegatedTask).toEqual(registration);
		const candidates = async () =>
			(
				await findContinuationCandidates({ narratorId: root, sessionSpaceId: space.id })
			).ordered.map((c) => c.blockId);
		expect(await candidates()).not.toContain(step.blockId);
		const later = new Date(Date.now() + 5 * 60_000);
		expect(await renewOutlineTaskLeases(sub, { now: later })).toBe(1);
		expect((await claimOf(task.blockId))?.expiresAt).toBe(
			new Date(later.getTime() + OUTLINE_TASK_LEASE.leaseMs).toISOString(),
		);
		expect(await idleOutlineTaskClaims(sub)).toBe(1);
		expect(await claimOf(task.blockId)).toMatchObject({ holderNarratorId: root, epoch: 1 });
		expect(await candidates()).toContain(step.blockId);
		const attach = () =>
			attachDelegatedReport({
				subagentId: sub,
				delegated: { ...registration, locale: "zh-CN" },
				logicalRunId: "retry-run",
				text: "## 结论\n- 已修复",
				ending: "timed_out",
				principal: owner,
			});
		const note = await attach();
		expect(note).toContain('status="current"');
		expect(await attach()).toBe(note);
		const id = reportBlockId(sub, "retry-run");
		const block = await blockOf(id);
		expect(block.content).toMatch(/^报告（第 1 代 · .* UTC） · 未完成：超时$/);
		expect(
			(await outlineStore.listChildren(space.id, task.blockId, 50)).filter((b) => b.id === id),
		).toHaveLength(1);
		expect((await blockOf(task.blockId)).taskJson?.status).toBe("doing");
		await write(space.id, root, owner, [
			{ op: "setTask", block: { id: task.blockId }, task: { status: "done" } },
		]);
		const commits = await db
			.select()
			.from(outlineCommits)
			.where(eq(outlineCommits.spaceId, space.id));
		for (const [actorId, narratorId] of [
			[OUTLINE_DELEGATION_ACTOR, root],
			[OUTLINE_REPORT_ACTOR, sub],
		]) {
			expect(commits.filter((c) => c.actorId === actorId)).toMatchObject([
				{
					kind: "edit",
					actorKind: "system",
					narratorId,
					toolCallId: input.toolCallId,
					responsibleUserId: owner,
				},
			]);
		}
	});

	test.each(["another session", "a person", "deleted", "reopened", "finished"] as const)(
		"classifies reports against the current task state: %s",
		async (change) => {
			const { owner, root, sub, space, task, input } = await sample();
			const { registration } = await delegateOutlineTask(input);
			delegationStarted(sub);
			const block = { id: task.blockId };
			const other = await rootSession(owner, { title: "Other session" });
			if (change === "another session") {
				await expireLease(task.blockId);
				await write(space.id, other, owner, [{ op: "setTask", block, task: { status: "doing" } }]);
			} else if (change === "a person") {
				for (const status of ["todo", "doing"] as const)
					await writeOutline({
						spaceId: space.id,
						responsibleUserId: owner,
						actor: { kind: "human", id: owner },
						ops: [{ op: "setTask", block, task: { status } }],
					});
			} else if (change === "deleted") {
				await write(space.id, root, owner, [{ op: "delete", block }]);
			} else {
				await write(space.id, root, owner, [
					{ op: "setTask", block, task: { status: change === "finished" ? "done" : "todo" } },
				]);
			}
			const reason = {
				"another session": "taken_over",
				"a person": "taken_over",
				deleted: "gone",
				reopened: "reopened",
				finished: "ended",
			}[change];
			const claim = await claimOf(task.blockId);
			const note = await attachDelegatedReport({
				subagentId: sub,
				delegated: registration,
				logicalRunId: "late-run",
				text: REPORT,
				ending: "completed",
				principal: owner,
			});
			expect(note).toContain('status="late"');
			expect(note).toContain(`reason="${reason}"`);
			expect(await claimOf(task.blockId)).toEqual(claim);
			const id = reportBlockId(sub, "late-run");
			if (change === "deleted") {
				expect(await outlineStore.getBlock(id)).toBeNull();
				return;
			}
			const report = await blockOf(id);
			expect(report.content).toMatch(/^Late report \(generation 1/);
			expect(report.taskJson).toBeNull();
			if (change === "another session") {
				expect(note).toContain('the session "Other session"');
				expect(note).toContain("Do not tick the task done");
				expect(await treeUnder(space.id, report.id)).toEqual([
					{
						content: "# Findings",
						children: [
							{
								content: "The race is in refresh():",
								children: [
									"it reuses the token it read before the lock \\[[Kx81mPqa/Ab3dEf9Q]]",
									"[ ] a regression test is still missing @agent:w-auth",
								],
							},
							{
								content: "## Evidence",
								children: [
									"| case | result |\n| --- | --- |\n| two refreshes | second one rejected |",
									"```ts\nawait refresh(); // auth.ts:42\n```",
								],
							},
						],
					},
				]);
				await expect(
					write(space.id, root, owner, [{ op: "setTask", block, task: { status: "done" } }]),
				).rejects.toBeInstanceOf(OutlineTaskClaimedError);
			}
		},
	);
});
