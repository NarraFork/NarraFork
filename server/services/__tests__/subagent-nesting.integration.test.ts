/**
 * Two-level subagent nesting (Project Teams S1) through the real services: a primary's
 * `worker` subagent may launch and await helpers; a helper never launches anything.
 *
 * What has to hold:
 *  1. each backstop (visibility, creation, control) refuses a third level, also when the
 *     helper's stored ceiling lost its level stamp (the parent chain decides too);
 *  2. a read-only subagent cannot create a writable helper;
 *  3. reach: a worker reaches its parent, siblings and own helpers; a helper reaches its
 *     parent and siblings; the primary does not reach its grandchildren; Await only
 *     targets agents the caller launched;
 *  4. a helper's permission request reaches the primary's page and panel state, and is
 *     approvable by someone with write access on the root, not by others;
 *  5. stopping a worker affects only its run, never independent helpers or siblings;
 *  6. after a restart a helper's background run fails explicitly and its parent is told;
 *  7. TeamStatus prints the tree, and a worker's card snapshot lists its helpers.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import {
	aclGrants,
	backgroundTasks,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import { teamStatusTool } from "../../lib/agent/tools/team-status";
import type { ToolContext } from "../../lib/agent/types";
import { generateId } from "../../lib/id";
import { codexLineageFromTraits, promptCacheKeyFromTraits } from "../../lib/narrator-utils";
import { parseRuntimePolicyTraits, withRuntimePolicyTrait } from "../../lib/runtime-policy-trait";
import * as ws from "../../websocket/narrator-ws";
import {
	resolveCommunicationSendTargets,
	sendSubagentMessageDetailed,
} from "../agent-communication";
import { getExecutionOwner, setRunControl, tryClaimExecution } from "../agent-runtime/ownership";
import {
	compileDelegationPolicy,
	isRuntimeToolAllowed,
	MAX_DELEGATION_DEPTH,
	resolveRuntimePolicy,
	withDelegationDepth,
} from "../agent-runtime/policy";
import { controlRun } from "../agent-runtime/run";
import { DELEGATION_DEPTH_LIMIT_MESSAGE, delegationDepthOf } from "../delegation-depth";
import { canWriteNarrator } from "../narrator-acl";
import { authorizeAgentControl } from "../narrator-control";
import { getNarratorPanelState } from "../narrator-panel-state";
import { narratorService } from "../narrator-service";
import {
	broadcastPermissionFrame,
	nestedSubagentRootOf,
	resetNestedSubagentRoots,
} from "../nested-subagent-routing";
import { listNestedSubagents, loadNestedSubagentSummaries } from "../subagent-nested";
import { resetTraitLayerCaches, resolveNarratorRuntimePolicy } from "../trait-layer-service";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";

const created: string[] = [];
const userIds: string[] = [];

afterEach(async () => {
	resetTraitLayerCaches();
	resetNestedSubagentRoots();
	for (const id of created) {
		getExecutionOwner(id)?.release();
	}
	const ids = created.splice(0);
	if (ids.length) {
		await db.delete(backgroundTasks).where(inArray(backgroundTasks.parentNarratorId, ids));
		await db
			.delete(narratorBufferedMessages)
			.where(inArray(narratorBufferedMessages.narratorId, ids));
		await db.delete(narratorToolCalls).where(inArray(narratorToolCalls.narratorId, ids));
		await db.delete(narratorMessageRefs).where(inArray(narratorMessageRefs.narratorId, ids));
		await db.delete(narratorMessages).where(inArray(narratorMessages.narratorId, ids));
		await db.delete(aclGrants).where(inArray(aclGrants.scopeId, ids));
		await db
			.update(narrators)
			.set({
				parentNarratorId: null,
				aclRootNarratorId: null,
				policySourceNarratorId: null,
				runtimeRegistrationJson: null,
			})
			.where(inArray(narrators.id, ids));
		await db.delete(narrators).where(inArray(narrators.id, ids));
	}
	const users_ = userIds.splice(0);
	if (users_.length) await db.delete(users).where(inArray(users.id, users_));
});

async function makeUser(label: string): Promise<string> {
	const id = generateId();
	await db.insert(users).values({
		id,
		username: `${label}-${id}`,
		passwordHash: "x",
		role: "user",
		createdAt: new Date().toISOString(),
	});
	userIds.push(id);
	return id;
}

async function subagent(parentNarratorId: string, subagentType: string, title?: string) {
	const row = await narratorService.createSubagent({
		subagentOriginKind: "standalone",
		parentNarratorId,
		subagentType,
		title,
		cwd: ".",
	});
	created.push(row.id);
	return row.id;
}

/** primary → worker (level 1) → helper (level 2), plus a level-1 sibling and a level-2 sibling. */
async function tree(ownerUserId?: string) {
	const primary = (await narratorService.create({ locale: "en", ownerUserId })).id;
	created.push(primary);
	const worker = await subagent(primary, "worker", "worker");
	const sibling = await subagent(primary, "general", "sibling");
	const helper = await subagent(worker, "general", "helper");
	const helperSibling = await subagent(worker, "explore", "helper-sibling");
	return { primary, worker, sibling, helper, helperSibling };
}

function ctx(narratorId: string): ToolContext {
	return {
		narratorId,
		cwd: ".",
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" as const }),
	};
}

/** A Send call row on `caller`, so a delivery has an exact tool receipt. */
function sendInput(caller: string, ids: string[]) {
	const messageId = generateId();
	const now = new Date().toISOString();
	db.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId: caller,
			role: "assistant",
			contentJson: [],
			createdAt: now,
		})
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: `${messageId}-tool`,
			narratorId: caller,
			messageId,
			toolUseId: `${messageId}-use`,
			toolName: "Send",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			status: "running",
			createdAt: now,
		})
		.run();
	return {
		callerNarratorId: caller,
		ids,
		toolUseId: `${messageId}-use`,
		toolCallBinding: { toolCallId: `${messageId}-tool`, attempt: 1 },
		message: "hello",
		signal: new AbortController().signal,
		locale: "en",
	} satisfies Parameters<typeof sendSubagentMessageDetailed>[0];
}

/** A pending tool call of `owner`, placed under `parentToolUseId`. */
function pendingCall(owner: string, parentToolUseId: string | null) {
	const id = generateId();
	const now = new Date().toISOString();
	db.insert(narratorMessages)
		.values({
			id: `m-${id}`,
			narratorId: owner,
			role: "assistant",
			contentJson: [],
			parentToolUseId,
			createdAt: now,
		})
		.run();
	db.insert(narratorToolCalls)
		.values({
			id,
			narratorId: owner,
			messageId: `m-${id}`,
			toolUseId: `use-${id}`,
			toolName: "Bash",
			inputJson: { command: "ls" },
			status: "pending",
			createdAt: now,
		})
		.run();
	return id;
}

/** An Agent call in `owner`'s own transcript, i.e. the placement of a child it launched. */
async function agentCall(owner: string): Promise<string> {
	const id = generateId();
	const now = new Date().toISOString();
	await db.insert(narratorMessages).values({
		id: `m-${id}`,
		narratorId: owner,
		role: "assistant",
		contentJson: [],
		createdAt: now,
	});
	await db.insert(narratorMessageRefs).values({
		id: `r-${id}`,
		narratorId: owner,
		messageId: `m-${id}`,
		seq: 1,
	});
	await db.insert(narratorToolCalls).values({
		id,
		narratorId: owner,
		messageId: `m-${id}`,
		toolUseId: `agent-${id}`,
		toolName: "Agent",
		status: "running",
		createdAt: now,
	});
	return `agent-${id}`;
}

/** An independent execution with a real ownership epoch, no caller task/projection. */
function ownRun(id: string) {
	const owner = tryClaimExecution(id, "run");
	if (!owner) throw new Error("Expected fresh execution");
	const cancel = new AbortController();
	setRunControl(owner, {
		startedAt: Date.now(),
		cancel,
		timedOut: false,
		terminal: new Promise(() => {}),
	});
	return cancel;
}

describe("depth backstops", () => {
	test("visibility: a worker sees Agent, its helper never does, whatever its template", () => {
		const worker = resolveRuntimePolicy([
			withDelegationDepth(compileDelegationPolicy({ template: "worker" }), 1),
		]);
		expect(worker.delegationDepth).toBe(1);
		expect(worker.capabilities.spawnAgent).toBe(true);
		expect(isRuntimeToolAllowed(worker, "Agent")).toBe(true);
		expect(isRuntimeToolAllowed(worker, "Watch")).toBe(true);
		expect(isRuntimeToolAllowed(worker, "Await")).toBe(false);
		// A worker template at the deepest level, and an unrestricted declaration that only
		// says "level 2", both lose spawning and agent waits.
		for (const declarations of [
			[withDelegationDepth(compileDelegationPolicy({ template: "worker" }), 2)],
			[{ version: 1 as const, delegationDepth: MAX_DELEGATION_DEPTH }],
			[
				compileDelegationPolicy({ template: "worker" }),
				{ version: 1 as const, delegationDepth: 2 },
			],
		]) {
			const policy = resolveRuntimePolicy(declarations);
			expect(policy.capabilities.spawnAgent).toBe(false);
			for (const name of ["Agent", "Task", "ContinueTask", "ForkNarrator"])
				expect(isRuntimeToolAllowed(policy, name)).toBe(false);
		}
		// Existing templates keep their behaviour: none of them spawns.
		for (const template of ["general", "review", "explore", "plan", "search"]) {
			const policy = resolveRuntimePolicy([compileDelegationPolicy({ template })]);
			expect(policy.capabilities.spawnAgent).toBe(false);
			expect(isRuntimeToolAllowed(policy, "Agent")).toBe(false);
		}
	});

	test("creation: a helper is stamped level 2 and cannot create a third level", async () => {
		const { primary, worker, helper } = await tree();
		expect(await delegationDepthOf(primary)).toBe(0);
		expect(await delegationDepthOf(worker)).toBe(1);
		expect(await delegationDepthOf(helper)).toBe(2);
		const helperRow = await narratorService.getById(helper);
		expect(parseRuntimePolicyTraits(helperRow.traits)[0]?.delegationDepth).toBe(2);
		expect((await resolveNarratorRuntimePolicy(helper)).capabilities.spawnAgent).toBe(false);
		expect(await captureWorkerRejectionThrower(subagent(helper, "general"))).toThrow(
			DELEGATION_DEPTH_LIMIT_MESSAGE,
		);
		// Even when the helper's ceiling lost its stamp and was made unrestricted, the parent
		// chain still places it at level 2.
		await db
			.update(narrators)
			.set({ traits: withRuntimePolicyTrait(["standalone"], { version: 1 }) })
			.where(eq(narrators.id, helper));
		resetTraitLayerCaches();
		expect(await captureWorkerRejectionThrower(subagent(helper, "worker"))).toThrow(
			DELEGATION_DEPTH_LIMIT_MESSAGE,
		);
	});

	test("creation: a general subagent still cannot spawn", async () => {
		const { sibling } = await tree();
		expect(await captureWorkerRejectionThrower(subagent(sibling, "general"))).toThrow(
			"capability ceiling",
		);
	});

	test("creation: Codex lineage and the root cache key persist across nesting", async () => {
		const primary = (await narratorService.create({ locale: "en" })).id;
		created.push(primary);
		await db
			.update(narrators)
			.set({ apiConversationId: "root-thread" })
			.where(eq(narrators.id, primary));
		const worker = await narratorService.createSubagent({
			subagentOriginKind: "standalone",
			parentNarratorId: primary,
			parentTurnId: "root-turn",
			subagentType: "worker",
			cwd: ".",
		});
		created.push(worker.id);

		expect(codexLineageFromTraits(worker.traits)).toEqual({
			kind: "subagent",
			sessionId: "root-thread",
			parentThreadId: "root-thread",
			parentTurnId: "root-turn",
			rootTurnId: "root-turn",
			agentName: `/root/${worker.id}`,
		});
		expect(promptCacheKeyFromTraits(worker.traits)).toBeUndefined();

		await db
			.update(narrators)
			.set({ apiConversationId: "worker-thread" })
			.where(eq(narrators.id, worker.id));
		const helper = await narratorService.createSubagent({
			subagentOriginKind: "standalone",
			parentNarratorId: worker.id,
			parentTurnId: "worker-turn",
			rootTurnId: "root-turn",
			subagentType: "general",
			cwd: ".",
		});
		created.push(helper.id);
		const persistedHelper = await narratorService.getById(helper.id);

		expect(codexLineageFromTraits(persistedHelper.traits)).toEqual({
			kind: "subagent",
			sessionId: "root-thread",
			parentThreadId: "worker-thread",
			parentTurnId: "worker-turn",
			rootTurnId: "root-turn",
			agentName: `/root/${worker.id}/${helper.id}`,
		});
		expect(promptCacheKeyFromTraits(persistedHelper.traits)).toBeUndefined();

		const noTurn = await subagent(primary, "general");
		const noTurnLineage = codexLineageFromTraits((await narratorService.getById(noTurn)).traits);
		expect(noTurnLineage?.parentTurnId).toBeUndefined();
		expect(noTurnLineage?.rootTurnId).toBeUndefined();
	});

	test("control: the worker controls its helper; a level-2 narrator controls nobody", async () => {
		const { worker, helper } = await tree();
		await narratorService.updateStatus(helper, "working");
		const target = await authorizeAgentControl({
			callerNarratorId: worker,
			targetNarratorId: helper,
			action: "stop",
		});
		expect(target.id).toBe(helper);
		// A row registered as controlled by the helper (only possible by tampering).
		const { delegationRegistration } = await import("../../lib/validators/runtime-registration");
		const forged = await subagent(worker, "general");
		await db
			.update(narrators)
			.set({ runtimeRegistrationJson: delegationRegistration(helper, "general") })
			.where(eq(narrators.id, forged));
		// The helper's own stored ceiling is unrestricted here; the chain still refuses.
		await db
			.update(narrators)
			.set({ traits: withRuntimePolicyTrait(["standalone"], { version: 1 }) })
			.where(eq(narrators.id, helper));
		resetTraitLayerCaches();
		expect(
			await captureWorkerRejectionThrower(
				authorizeAgentControl({
					callerNarratorId: helper,
					targetNarratorId: forged,
					action: "stop",
				}),
			),
		).toThrow(DELEGATION_DEPTH_LIMIT_MESSAGE);
	});

	test("a read-only subagent cannot create a writable helper", async () => {
		const primary = (await narratorService.create({ locale: "en" })).id;
		created.push(primary);
		const readOnlyWorker = await subagent(primary, "worker");
		await db
			.update(narrators)
			.set({
				traits: withRuntimePolicyTrait(["standalone"], {
					...withDelegationDepth(compileDelegationPolicy({ template: "worker" }), 1),
					readOnly: true,
				}),
			})
			.where(eq(narrators.id, readOnlyWorker));
		resetTraitLayerCaches();
		expect((await resolveNarratorRuntimePolicy(readOnlyWorker)).capabilities.spawnAgent).toBe(true);
		const helper = await subagent(readOnlyWorker, "general");
		const policy = await resolveNarratorRuntimePolicy(helper);
		expect(policy.tools.readOnly).toBe(true);
		expect(isRuntimeToolAllowed(policy, "Write")).toBe(false);
		expect(isRuntimeToolAllowed(policy, "Edit")).toBe(false);
		// The stored ceiling says so too, not only the live source chain.
		const row = await narratorService.getById(helper);
		expect(parseRuntimePolicyTraits(row.traits)[0]?.readOnly).toBe(true);
	});
});

describe("reach", () => {
	test("Send: any member of the communication forest, not another unconnected tree", async () => {
		const owner = await makeUser("communication-owner");
		const { primary, worker, sibling, helper, helperSibling } = await tree(owner);
		const ids = async (caller: string, selector: string) =>
			(await resolveCommunicationSendTargets({ callerNarratorId: caller, id: selector })).map(
				(n) => n.id,
			);
		expect(await ids(worker, helper)).toEqual([helper]);
		expect(await ids(worker, sibling)).toEqual([sibling]);
		expect(await ids(helper, helperSibling)).toEqual([helperSibling]);
		expect(await ids(primary, worker)).toEqual([worker]);
		expect(await ids(primary, helper)).toEqual([helper]);
		expect(await ids(helper, sibling)).toEqual([sibling]);
		expect(await ids(sibling, helper)).toEqual([helper]);
		// The same writer owns the other tree; topology, not ACL, blocks this Send.
		const other = await tree(owner);
		expect(
			await captureWorkerRejectionThrower(
				sendSubagentMessageDetailed(sendInput(worker, [other.helper])),
			),
		).toThrow("Communication target is unavailable or disconnected");
		expect(
			await db.query.narratorBufferedMessages.findMany({
				where: eq(narratorBufferedMessages.narratorId, other.helper),
			}),
		).toHaveLength(0);

		// A helper reports to its parent (a subagent itself) through "parent".
		const toParent = await sendSubagentMessageDetailed(sendInput(helper, ["parent"]));
		expect(toParent.targets.map((t) => [t.id, t.status === "failed"])).toEqual([[worker, false]]);
		// The worker writes to its helper as its parent.
		const toChild = await sendSubagentMessageDetailed(sendInput(worker, [helper]));
		expect(toChild.targets.map((t) => t.status)).not.toContain("failed");
		// The model-facing projection names the worker as the helper's parent, not a sibling.
		const queued = await db.query.narratorBufferedMessages.findMany({
			where: eq(narratorBufferedMessages.narratorId, helper),
		});
		expect(queued).toHaveLength(1);
		expect(JSON.stringify(queued[0])).toContain("[Message from the parent narrator]");
		expect(JSON.stringify(queued[0])).not.toContain("sibling subagent");
		const toGrandchild = await sendSubagentMessageDetailed(sendInput(primary, [helper]));
		expect(toGrandchild.targets).toEqual([
			expect.objectContaining({ id: helper, status: "queued" }),
		]);
	});

	test("Watch rejects agent targets, even a directly controlled helper", async () => {
		const { worker, helper } = await tree();
		const { watchTool } = await import("../../lib/agent/tools/watch");
		expect(watchTool.parameters.safeParse({ type: "bash", id: "cmd" }).success).toBe(true);
		expect(watchTool.parameters.safeParse({ type: "terminal", id: "term" }).success).toBe(true);
		expect((await watchTool.execute({ type: "agent", id: helper }, ctx(worker))).isError).toBe(
			true,
		);
	});
});

describe("approvals reach the root", () => {
	test("a helper's request is forwarded to the root page and listed in its panel state", async () => {
		const { primary, worker, helper } = await tree();
		expect(nestedSubagentRootOf(helper)).toBe(primary);
		expect(nestedSubagentRootOf(worker)).toBeUndefined();

		const sent: Array<[string, unknown]> = [];
		const spy = spyOn(ws, "broadcastToNarrator").mockImplementation((id, frame) => {
			sent.push([id, frame]);
		});
		try {
			broadcastPermissionFrame(helper, worker, {
				type: "permission_resolved",
				narratorId: worker,
				requestId: "r1",
				toolUseId: "u1",
				ownerNarratorId: helper,
				subagentNarratorId: helper,
			});
		} finally {
			spy.mockRestore();
		}
		expect(sent.map(([id, frame]) => [id, (frame as { narratorId: string }).narratorId])).toEqual([
			[worker, worker],
			[primary, primary],
		]);

		const placement = await agentCall(worker);
		const request = pendingCall(helper, placement);
		const stray = pendingCall(helper, "not-a-worker-call");
		const rootPanel = await getNarratorPanelState(primary, "viewer");
		const listed = rootPanel.permissions.map((p: { id: string }) => p.id);
		expect(listed).toContain(request);
		expect(listed).not.toContain(stray);
		const item = rootPanel.permissions.find((p: { id: string }) => p.id === request);
		expect(item?.subagentNarratorId).toBe(helper);
	});

	test("write access on the root decides who may approve a helper's request", async () => {
		const owner = await makeUser("owner");
		const colleague = await makeUser("colleague");
		const stranger = await makeUser("stranger");
		const { primary, helper } = await tree(owner);
		const helperRow = await narratorService.getById(helper);
		expect(helperRow.aclRootNarratorId).toBe(primary);
		const as = (userId: string) => ({ userId, isAdmin: false });
		expect(await canWriteNarrator(helperRow, as(owner))).toBe(true);
		expect(await canWriteNarrator(helperRow, as(colleague))).toBe(false);
		await db.insert(aclGrants).values({
			id: generateId(),
			scopeType: "narrator",
			scopeId: primary,
			principalType: "user",
			principalId: colleague,
			capability: "write",
			createdAt: new Date().toISOString(),
		});
		expect(await canWriteNarrator(helperRow, as(colleague))).toBe(true);
		expect(await canWriteNarrator(helperRow, as(stranger))).toBe(false);
	});
});

describe("stop and restart", () => {
	test("stopping a worker cancels only its own loop, not controlled helpers or siblings", async () => {
		const { primary, worker, sibling, helper, helperSibling } = await tree();
		for (const id of [sibling, helper, helperSibling])
			await narratorService.updateStatus(id, "working");
		const workerRun = ownRun(worker);
		const helperRun = ownRun(helper);
		const ungrantedRun = ownRun(helperSibling);
		await db
			.update(narrators)
			.set({ runtimeRegistrationJson: { version: 1 } })
			.where(eq(narrators.id, helperSibling));
		const siblingRun = ownRun(sibling);

		expect(await controlRun(worker, { kind: "cancel", reason: "test" })).toBe(true);
		expect(workerRun.signal.aborted).toBe(true);
		expect(helperRun.signal.aborted).toBe(false);
		expect(ungrantedRun.signal.aborted).toBe(false);
		// An idle primary's Stop is likewise not a group cancellation.
		expect(await controlRun(primary, { kind: "stop" })).toBe(false);
		expect(siblingRun.signal.aborted).toBe(false);
	});
});

describe("tree views", () => {
	test("TeamStatus shows the primary each agent's helpers; card snapshots list them", async () => {
		const { primary, worker, helper, helperSibling } = await tree();
		await narratorService.updateStatus(helperSibling, "idle");
		const out = (await teamStatusTool.execute({ action: "list_agents" }, ctx(primary))).output;
		const lines = out.split("\n");
		const workerLine = lines.findIndex((line) => line.includes(`id=${worker}`));
		expect(workerLine).toBeGreaterThan(-1);
		const nested = lines.filter((line) => line.startsWith("  - kind=agent"));
		expect(nested.some((line) => line.includes(`id=${helper}`))).toBe(true);
		expect(nested.some((line) => line.includes(`id=${helperSibling}`))).toBe(true);
		expect(out).toContain("Sibling subagents (2):");

		pendingCall(helper, null);
		const summaries = await loadNestedSubagentSummaries([worker, helper]);
		expect(summaries.has(helper)).toBe(false);
		const summary = summaries.get(worker);
		expect(summary?.total).toBe(2);
		// Active first.
		expect(summary?.agents[0]).toMatchObject({
			subagentNarratorId: helper,
			status: "working",
			subagentType: "general",
			awaitingPermission: true,
		});
		expect(summary?.agents[1]?.awaitingPermission).toBeUndefined();
	});
});

describe("review round 1", () => {
	test("Stop on an idle worker leaves the independent helpers running", async () => {
		const { primary, worker, helper } = await tree();
		await narratorService.updateStatus(worker, "idle");
		await narratorService.updateStatus(helper, "working");
		const helperRun = ownRun(helper);
		const { stopTool } = await import("../../lib/agent/tools/stop");
		const out = await stopTool.execute({ type: "agent", id: worker }, ctx(primary));
		expect(out.isError).toBe(true);
		expect(out.output).toContain("is not running");
		expect(helperRun.signal.aborted).toBe(false);
		// Repeating Stop must not discover or cancel another independent loop.
		const again = await stopTool.execute({ type: "agent", id: worker }, ctx(primary));
		expect(again.isError).toBe(true);
		expect(again.output).toContain("is not running");
	});

	test("an explicit Stop rechecks authorization before cancelling its target", async () => {
		const { primary, worker, helper } = await tree();
		const workerRun = ownRun(worker);
		const helperRun = ownRun(helper);
		const { stopTool } = await import("../../lib/agent/tools/stop");
		const out = await stopTool.execute(
			{ type: "agent", id: worker },
			{
				...ctx(primary),
				recheckAuthorization: async () => {
					throw new Error("revoked");
				},
			},
		);
		expect(out.isError).toBe(true);
		expect(out.output).toContain("revoked");
		expect(workerRun.signal.aborted).toBe(false);
		expect(helperRun.signal.aborted).toBe(false);
	});

	test("an authorized Stop cancels the selected worker but not its helper", async () => {
		const { primary, worker, helper } = await tree();
		const workerRun = ownRun(worker);
		const helperRun = ownRun(helper);
		const { stopTool } = await import("../../lib/agent/tools/stop");
		const out = await stopTool.execute({ type: "agent", id: worker }, ctx(primary));
		expect(out.isError).toBeFalsy();
		expect(workerRun.signal.aborted).toBe(true);
		expect(helperRun.signal.aborted).toBe(false);
	});

	test("a helper that failed or was stopped says so in its card row", async () => {
		const { worker, helper, helperSibling } = await tree();
		const third = await subagent(worker, "general", "third");
		await narratorService.updateStatus(helper, "idle", { substatus: ["error"] });
		await narratorService.updateStatus(helperSibling, "idle", { substatus: ["interrupted"] });
		await narratorService.updateStatus(third, "idle", { substatus: ["unread"] });
		const agents = (await loadNestedSubagentSummaries([worker])).get(worker)?.agents ?? [];
		const ended = Object.fromEntries(agents.map((a) => [a.subagentNarratorId, a.ended]));
		expect(ended[helper]).toBe("failed");
		expect(ended[helperSibling]).toBe("stopped");
		expect(ended[third]).toBeUndefined();
	});

	test("archived and deleted helpers are forgotten by the root routing", async () => {
		const { primary, worker, helper, helperSibling } = await tree();
		expect(nestedSubagentRootOf(helper)).toBe(primary);
		await narratorService.updateStatus(helper, "archived");
		expect(nestedSubagentRootOf(helper)).toBeUndefined();
		expect(nestedSubagentRootOf(helperSibling)).toBe(primary);
		const { eventBus } = await import("../../lib/event-bus");
		eventBus.emit({ type: "narrator:deleted", narratorId: helperSibling, title: null });
		expect(nestedSubagentRootOf(helperSibling)).toBeUndefined();
		expect(nestedSubagentRootOf(worker)).toBeUndefined();
	});

	test("helper listings for many cards are paged, never cut", async () => {
		const { worker, helper } = await tree();
		const ids = [...Array.from({ length: 150 }, (_, i) => `missing-${i}`), worker];
		const listed = await listNestedSubagents(ids, 5);
		expect(listed.get(worker)?.subagents.map((row) => row.id)).toContain(helper);
	});

	test("no user template can take a built-in's name, in any spelling", async () => {
		const { rm } = await import("node:fs/promises");
		const { join } = await import("node:path");
		const { narraforkDir } = await import("../../lib/settings");
		const service = await import("../custom-subagent-service");
		const def = {
			description: "mine",
			toolAccess: "readOnly" as const,
			customTools: [],
			defaultModel: "",
			prompt: "Injected prompt.",
		};
		const mine = join(narraforkDir, "subagents", "my-helper");
		try {
			for (const name of ["Worker", "WORKER", " worker ", "General", "search"])
				expect(await captureWorkerRejectionThrower(service.create({ ...def, name }))).toThrow(
					"built-in",
				);
			await service.create({ ...def, name: "my-helper" });
			expect(
				await captureWorkerRejectionThrower(
					service.update("my-helper", { ...def, name: "Worker" }),
				),
			).toThrow("built-in");
			// Any spelling of a built-in name means the built-in, never a user's file.
			for (const name of ["worker", "Worker", "WORKER"])
				expect(await service.resolveTemplateDefinition(name)).toBeNull();
			const builtin = resolveRuntimePolicy([await service.compileDelegationCeiling("worker")]);
			expect(builtin.capabilities.spawnAgent).toBe(true);
			expect(await service.resolveTemplateDefinition("my-helper")).not.toBeNull();
		} finally {
			await rm(mine, { recursive: true, force: true });
			await rm(join(narraforkDir, "subagents", "worker"), { recursive: true, force: true });
		}
	});

	test("a built-in name in any capitalisation means that built-in", async () => {
		const service = await import("../custom-subagent-service");
		expect(service.canonicalTemplateName("Worker")).toBe("worker");
		expect(service.canonicalTemplateName("GENERAL")).toBe("general");
		expect(service.canonicalTemplateName("my-helper")).toBe("my-helper");
		const worker = resolveRuntimePolicy([await service.compileDelegationCeiling("Worker")]);
		expect(worker.capabilities.spawnAgent).toBe(true);
		expect(worker.tools.readOnly).toBe(false);
		const general = resolveRuntimePolicy([await service.compileDelegationCeiling("General")]);
		expect(general.tools.readOnly).toBe(false);
	});

	test("every built-in directory is moved aside; a symlink is left alone; a failed write moves nothing", async () => {
		const { mkdir, readFile, rm, stat, symlink, writeFile, lstat } = await import(
			"node:fs/promises"
		);
		const { join } = await import("node:path");
		const { narraforkDir } = await import("../../lib/settings");
		const service = await import("../custom-subagent-service");
		const root = join(narraforkDir, "subagents");
		const outside = join(narraforkDir, "outside-template");
		const file = (name: string) =>
			`---\nname: ${name}\ndescription: mine\ntoolAccess: general\n---\n\nMy ${name} prompt.\n`;
		const cleanup = async () => {
			for (const dir of ["general", "general-custom", "explore", "explore-custom"])
				await rm(join(root, dir), { recursive: true, force: true });
			await rm(outside, { recursive: true, force: true });
		};
		try {
			await mkdir(join(root, "general"), { recursive: true });
			await writeFile(join(root, "general", "SUBAGENT.md"), file("General"));
			await mkdir(outside, { recursive: true });
			await writeFile(join(outside, "SUBAGENT.md"), file("explore"));
			await symlink(outside, join(root, "explore"));

			// A failing write moves nothing and leaves the original untouched.
			const failing = await service.moveAsideReservedTemplates({
				writeFile: async () => {
					throw new Error("disk full");
				},
				rename: async () => {},
			});
			expect(failing).toEqual([]);
			expect(await readFile(join(root, "general", "SUBAGENT.md"), "utf-8")).toBe(file("General"));
			expect(await captureWorkerRejectionThrower(stat(join(root, "general-custom")))).toThrow();

			// A failing directory rename leaves the old directory, with its file already
			// renamed: never a `-custom` directory whose file claims the reserved name.
			const fs = await import("node:fs/promises");
			const halfway = await service.moveAsideReservedTemplates({
				writeFile: (path, data) => fs.writeFile(path, data, "utf-8"),
				rename: async (from, to) => {
					if (to.endsWith("-custom")) throw new Error("rename refused");
					await fs.rename(from, to);
				},
			});
			expect(halfway).toEqual([]);
			expect(await captureWorkerRejectionThrower(stat(join(root, "general-custom")))).toThrow();

			expect(await service.moveAsideReservedTemplates()).toEqual(["general-custom"]);
			const moved = await service.resolveTemplateDefinition("general-custom");
			expect(moved?.name).toBe("general-custom");
			expect(moved?.prompt).toBe("My General prompt.");
			expect(await captureWorkerRejectionThrower(stat(join(root, "general")))).toThrow();
			// The symlinked directory is neither followed for the write nor moved.
			expect((await lstat(join(root, "explore"))).isSymbolicLink()).toBe(true);
			expect(await readFile(join(outside, "SUBAGENT.md"), "utf-8")).toBe(file("explore"));
			expect(await captureWorkerRejectionThrower(stat(join(root, "explore-custom")))).toThrow();
		} finally {
			await cleanup();
		}
	});

	test("a template that already used the name worker is moved aside, not lost", async () => {
		const { mkdir, readFile, rm, stat, writeFile } = await import("node:fs/promises");
		const { join } = await import("node:path");
		const { narraforkDir } = await import("../../lib/settings");
		const service = await import("../custom-subagent-service");
		const root = join(narraforkDir, "subagents");
		const file =
			"---\nname: worker\ndescription: mine\ntoolAccess: readOnly\n---\n\nMy own worker prompt.\n";
		try {
			// `worker-custom` is taken, so the old template lands on `worker-custom-2`.
			await mkdir(join(root, "worker-custom"), { recursive: true });
			await writeFile(
				join(root, "worker-custom", "SUBAGENT.md"),
				file.replace("name: worker", "name: worker-custom"),
			);
			await mkdir(join(root, "worker"), { recursive: true });
			await writeFile(join(root, "worker", "SUBAGENT.md"), file);
			expect(await service.moveAsideReservedTemplates()).toEqual(["worker-custom-2"]);
			expect(await captureWorkerRejectionThrower(stat(join(root, "worker")))).toThrow();
			const moved = await service.resolveTemplateDefinition("worker-custom-2");
			expect(moved?.name).toBe("worker-custom-2");
			expect(moved?.prompt).toBe("My own worker prompt.");
			expect(await readFile(join(root, "worker-custom", "SUBAGENT.md"), "utf-8")).toContain(
				"name: worker-custom",
			);
			// The built-in now always wins; a second pass has nothing to move.
			expect(await service.resolveTemplateDefinition("worker")).toBeNull();
			expect(await service.moveAsideReservedTemplates()).toEqual([]);
		} finally {
			for (const dir of ["worker", "worker-custom", "worker-custom-2"])
				await rm(join(root, dir), { recursive: true, force: true });
		}
	});
});
