/**
 * Stop, Send(doInterrupt) and Agent(archive) through the real tools and the real control
 * authorization (registered controller and real capability ceilings).
 * Only the effect sinks are observed (abort controllers, the archive mechanism); no
 * authorization dependency is mocked.
 */
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import {
	backgroundTasks,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import { stopTool } from "../../lib/agent/tools/stop";
import { agentTool } from "../../lib/agent/tools/task";
import type { ToolContext } from "../../lib/agent/types";
import { generateId } from "../../lib/id";
import * as communication from "../agent-communication";
import { sendSubagentMessageDetailed } from "../agent-communication";
import { getExecutionOwner, setRunControl, tryClaimExecution } from "../agent-runtime/ownership";
import { narratorService } from "../narrator-service";
import { type ActiveNarrator, activeNarrators } from "../narrator-session-state";
import * as lifecycle from "../subagent-lifecycle";
import { resetTraitLayerCaches } from "../trait-layer-service";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";

const created: string[] = [];
/** A turn in flight on `id`: the session's live controller, as for any session. */
function liveTurn(id: string): AbortController {
	const turn = new AbortController();
	activeNarrators.set(id, { narratorId: id, alive: true, abortController: turn } as ActiveNarrator);
	return turn;
}
const archived: string[] = [];

beforeAll(async () => {
	// Observe the archive mechanism (its own behaviour is covered by subagent-lifecycle tests).
	spyOn(lifecycle, "interruptAndArchiveSubagent").mockImplementation(async (id: string) => {
		archived.push(id);
		return { ok: true, alreadyArchived: false, archived: true, interrupted: false, id };
	});
});

afterEach(async () => {
	resetTraitLayerCaches();
	archived.length = 0;
	for (const id of created) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	const ids = created.splice(0);
	if (!ids.length) return;
	await db.delete(backgroundTasks).where(inArray(backgroundTasks.parentNarratorId, ids));
	await db
		.delete(narratorBufferedMessages)
		.where(inArray(narratorBufferedMessages.narratorId, ids));
	await db.delete(narratorToolCalls).where(inArray(narratorToolCalls.narratorId, ids));
	await db.delete(narratorMessageRefs).where(inArray(narratorMessageRefs.narratorId, ids));
	await db.delete(narratorMessages).where(inArray(narratorMessages.narratorId, ids));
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
});

async function team(ownerUserId?: string) {
	const parent = (await narratorService.create({ locale: "en", ownerUserId })).id;
	created.push(parent);
	const child = async () => {
		const row = await narratorService.createSubagent({
			subagentOriginKind: "standalone",
			parentNarratorId: parent,
			subagentType: "general",
			cwd: ".",
		});
		created.push(row.id);
		await narratorService.updateStatus(row.id, "working");
		return row.id;
	};
	return { parent, child: await child(), sibling: await child() };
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

function sendInput(caller: string, target: string) {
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
		ids: [target],
		toolUseId: `${messageId}-use`,
		toolCallBinding: { toolCallId: `${messageId}-tool`, attempt: 1 },
		message: "change course",
		signal: new AbortController().signal,
		locale: "en",
		doInterrupt: true,
	} satisfies Parameters<typeof sendSubagentMessageDetailed>[0];
}

describe("Stop(agent)", () => {
	test("only the controller can cancel an independent child run without a task projection", async () => {
		const { parent, child, sibling } = await team();
		const run = ownRun(child);
		const denied = await stopTool.execute({ type: "agent", id: child }, ctx(sibling));
		expect(denied.isError).toBe(true);
		expect(run.signal.aborted).toBe(false);
		const stopped = await stopTool.execute({ type: "agent", id: child }, ctx(parent));
		expect(stopped.isError).toBeFalsy();
		expect(run.signal.aborted).toBe(true);
	});
});

describe("Send(doInterrupt)", () => {
	const userId = "control-send-owner";
	beforeAll(() => {
		db.insert(users)
			.values({
				id: userId,
				username: userId,
				passwordHash: "test",
				createdAt: new Date().toISOString(),
			})
			.run();
	});
	test("the controller interrupts; a communicable sibling is refused before delivery", async () => {
		const { parent, child, sibling } = await team(userId);
		const turn = liveTurn(child);
		const input = { ...sendInput(sibling, child), userId };
		expect(
			(await communication.resolveCommunicationSendTargets(input)).map(({ id }) => id),
		).toEqual([child]);
		expect(await captureWorkerRejectionThrower(sendSubagentMessageDetailed(input))).toThrow(
			"not a direct child",
		);
		expect(turn.signal.aborted).toBe(false);
		expect(
			await db.query.narratorBufferedMessages.findMany({
				where: eq(narratorBufferedMessages.narratorId, child),
			}),
		).toHaveLength(0);
		const result = await sendSubagentMessageDetailed({ ...sendInput(parent, child), userId });
		expect(result.targets.map((target) => target.status)).toEqual(["queued"]);
		expect(turn.signal.aborted).toBe(true);
	});
});

describe("Agent(archive)", () => {
	test("the controller can archive an independent child; its sibling cannot", async () => {
		const { parent, child, sibling } = await team();
		// Address the target by id so selector resolution is not what decides.
		spyOn(communication, "resolveSubagentTargets").mockResolvedValue([]);
		const foreign = await agentTool.execute({ archive: child }, ctx(sibling));
		expect(foreign.isError).toBe(true);
		expect(foreign.output).toContain("not a direct child");

		expect(archived).toEqual([]);
		const done = await agentTool.execute({ archive: child }, ctx(parent));
		expect(done.isError).toBeFalsy();
		expect(archived).toEqual([child]);
	});
});
