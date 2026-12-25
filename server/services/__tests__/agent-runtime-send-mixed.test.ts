import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	agentMessageTasks,
	narratorBufferedMessages,
	narratorCommunicationNodes,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import { shutdownDbWorkerPool } from "../../lib/db-worker/pool";
import { withRuntimePolicyTrait } from "../../lib/runtime-policy-trait";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";

// Communication projection reads the production file path through its own Worker.
// Use the preload-isolated database so both readers observe the same committed rows.
const { db, sqlite } = await import("../../db");
const ws = { ...(await import("../../websocket/narrator-ws")) };
const broadcasts: Array<{ narratorId: string; type: string; model?: string }> = [];
mock.module("../../websocket/narrator-ws", () => ({
	...ws,
	broadcastToNarrator: (narratorId: string, message: { type: string; model?: string }) => {
		broadcasts.push({ narratorId, type: message.type, model: message.model });
	},
}));
const { sendSubagentMessageDetailed } = await import("../agent-communication");
const inbox = await import("../agent-runtime/inbox");
const { readAgentSteps, writeAgentSteps } = await import("../agent-steps");
const { drainCommunicationWork } = await import("../agent-runtime/async-work");
const settingsModule = await import("../../lib/settings");
const modelSwitch = await import("../subagent-model-switch");
const { shouldAutoAllowSendWithinScope } = await import("../narrator-permission");
const { createMailboxStore } = await import("../agent-runtime/mailbox");
const { getExecutionOwner, setRunControl, tryClaimExecution } =
	await import("../agent-runtime/ownership");
const { activeNarrators } = await import("../narrator-session-state");
const { sendTool } = await import("../../lib/agent/tools/send");
const { compileDelegationCeiling } = await import("../custom-subagent-service");
const ceiling = await compileDelegationCeiling("general");
const store = createMailboxStore(db);
/** A turn in flight: the session's live abort controller (the same for every session). */
function liveTurn(narratorId: string, controller: AbortController) {
	activeNarrators.set(narratorId, {
		narratorId,
		alive: true,
		abortController: controller,
	} as unknown as import("../narrator-session-state").ActiveNarrator);
}
const ids = [
	"parent-root",
	"sender-child",
	"sibling-a",
	"sibling-b",
	"foreign-root",
	"foreign-child",
];
const time = "2026-09-09T00:00:00.000Z";
let serial = 0;
beforeEach(() => {
	broadcasts.length = 0;
	for (const id of ids) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	cleanDb(sqlite);
	db.insert(users)
		.values({ id: "sender-user", username: "sender", passwordHash: "test", createdAt: time })
		.run();
	for (const id of ids) {
		const primary = id.endsWith("root");
		const parent = primary ? null : id === "foreign-child" ? "foreign-root" : "parent-root";
		db.insert(narrators)
			.values({
				id,
				title: id === "sibling-a" ? "Alpha analyst" : id,
				type: primary ? "primary" : "subagent",
				variant: primary ? "primary" : "subagent:general",
				parentNarratorId: parent,
				ownerUserId: "sender-user",
				aclRootNarratorId: parent,
				policySourceNarratorId: parent,
				runtimeRegistrationJson: parent ? delegationRegistration(parent, "general") : null,
				traits: withRuntimePolicyTrait(
					id === "sibling-a" ? ["subagent-alias:alpha"] : [],
					parent ? ceiling : null,
				),
				status: "working",
				isBackground: false,
				createdAt: time,
				updatedAt: time,
			})
			.run();
		db.insert(narratorCommunicationNodes)
			.values({
				narratorId: id,
				parentNarratorId: parent,
				originalParentNarratorId: parent,
				version: 1,
			})
			.run();
	}
	tryClaimExecution("parent-root", "run");
});
// A Send to a working, unowned recipient fires a real, un-awaited `wakeInboxIfEligible`
// probe that can outlive its test. A second Send to the same recipient while that probe
// is pending chains a follow-up `wakeInboxIfEligible` call once it settles, so a tail
// from one test could land inside a later test's `wakeInboxIfEligible` spy and be
// counted. Every probe and follow-up is tracked communication work: settle it here.
afterEach(async () => {
	await drainCommunicationWork();
});
afterAll(async () => {
	for (const id of ids) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	await shutdownDbWorkerPool();
});
function input(
	callerNarratorId = "sender-child",
	targets = ["parent", "sibling-a"],
): Parameters<typeof sendSubagentMessageDetailed>[0] {
	const id = `source-${++serial}`;
	db.insert(narratorMessages)
		.values({
			id,
			narratorId: callerNarratorId,
			role: "assistant",
			contentJson: [],
			createdAt: time,
		})
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: `${id}-tool`,
			narratorId: callerNarratorId,
			messageId: id,
			toolUseId: `${id}-use`,
			toolName: "Send",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			status: "running",
			createdAt: time,
		})
		.run();
	return {
		callerNarratorId,
		ids: targets,
		toolUseId: `${id}-use`,
		toolCallBinding: { toolCallId: `${id}-tool`, attempt: 1 },
		message: "same report",
		signal: new AbortController().signal,
		locale: "en",
	};
}
function rows(id?: string) {
	return id
		? db
				.select()
				.from(narratorBufferedMessages)
				.where(eq(narratorBufferedMessages.narratorId, id))
				.all()
		: db.select().from(narratorBufferedMessages).all();
}

test("foreground child sends parent+sibling in one call, all durable, parent owner unchanged", async () => {
	const owner = getExecutionOwner("parent-root");
	const request = input();
	const notices: Array<import("@shared/communication-tool").SendDeliveryTarget> = [];
	let count = 0;
	request.onTargetsResolved = (n) => {
		count = n;
	};
	request.onDeliveryResolved = (notice) => notices.push(notice);
	const result = await sendSubagentMessageDetailed(request);
	expect(result.targets.map((target) => [target.id, target.status])).toEqual([
		["parent-root", "queued"],
		["sibling-a", "queued"],
	]);
	expect(count).toBe(2);
	expect(notices).toHaveLength(2);
	expect(rows()).toHaveLength(2);
	expect(getExecutionOwner("parent-root")).toBe(owner);
	expect(result.output).toContain("safe input boundary");
	for (const target of result.targets)
		expect(target).toMatchObject({
			deliveryId: expect.any(String),
			deliveryMessageId: expect.any(String),
			revision: 1,
		});
	expect(
		rows().every(
			(row) =>
				row.kind === "agent_message" &&
				row.state === "queued" &&
				row.sourceToolCallId === request.toolCallBinding?.toolCallId,
		),
	).toBe(true);
});

test.each([undefined, false, true])(
	"display intent %s survives parent+sibling fanout without changing receipts",
	async (showToUser) => {
		const request = { ...input(), ...(showToUser === undefined ? {} : { showToUser }) };
		const result = await sendSubagentMessageDetailed(request);
		expect(result.targets.map((target) => [target.id, target.status])).toEqual([
			["parent-root", "queued"],
			["sibling-a", "queued"],
		]);
		for (const id of ["parent-root", "sibling-a"]) {
			const [saved] = await inbox.listInboxRows(id, ["agent_message"]);
			expect(JSON.parse(saved.metadataJson ?? "{}").delivery.showToUser).toBe(showToUser ?? false);
			expect(inbox.inboxDelivery(saved).showToUser).toBe(showToUser ?? false);
			expect(inbox.inboxDelivery(saved).text).toBe(request.message);
			expect(result.targets.find((target) => target.id === id)).not.toHaveProperty("showToUser");
		}
	},
);

test.each([undefined, false, true])(
	"display intent %s survives primary-to-child delivery",
	async (showToUser) => {
		const request = {
			...input("parent-root", ["sibling-a"]),
			...(showToUser === undefined ? {} : { showToUser }),
		};
		const result = await sendSubagentMessageDetailed(request);
		const [saved] = await inbox.listInboxRows("sibling-a", ["agent_message"]);
		expect(inbox.inboxDelivery(saved).showToUser).toBe(showToUser ?? false);
		expect(result.targets[0]).toMatchObject({ id: "sibling-a", status: "queued", revision: 1 });
	},
);

test("parent/main/id and sibling alias/title/id deduplicate by actual recipient", async () => {
	const result = await sendSubagentMessageDetailed(
		input("sender-child", ["parent", "main", "parent-root", "alpha", "Alpha analyst", "sibling-a"]),
	);
	expect(result.targets.map((target) => target.id)).toEqual(["parent-root", "sibling-a"]);
	expect(rows()).toHaveLength(2);
});

test("whole-call selector authorization rejects foreign or missing targets before any parent enqueue", async () => {
	for (const target of ["foreign-child", "nonexistent"]) {
		await expect(
			await captureWorkerRejectionThrower(
				sendSubagentMessageDetailed(input("sender-child", ["parent", target])),
			),
		).toThrow();
		expect(rows()).toHaveLength(0);
	}
});

test("a reachable archived exact ID fails individually, but an archived alias is not addressable", async () => {
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "sibling-a")).run();
	expect(
		await captureWorkerRejectionThrower(
			sendSubagentMessageDetailed(input("sender-child", ["parent", "alpha"])),
		),
	).toThrow("No accessible communication target");
	expect(rows()).toHaveLength(0);
	const result = await sendSubagentMessageDetailed(input());
	expect(result.targets.map((target) => [target.id, target.status])).toEqual([
		["parent-root", "queued"],
		["sibling-a", "failed"],
	]);
	expect(result.targets[1]?.error).toContain("archived");
	expect(rows("sibling-a")).toHaveLength(0);
	expect(rows("parent-root")).toHaveLength(1);
});

test("a target archived after preflight retains earlier parent and later sibling successes", async () => {
	const request = input("sender-child", ["parent", "sibling-a", "sibling-b"]);
	request.onTargetsResolved = () => {
		db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "sibling-a")).run();
	};
	const result = await sendSubagentMessageDetailed(request);
	expect(result.targets.map((target) => target.status)).toEqual(["queued", "failed", "queued"]);
	expect(
		rows()
			.map((row) => row.narratorId)
			.sort(),
	).toEqual(["parent-root", "sibling-b"]);
});

test("full parent queue does not prevent sibling delivery and no old entry is evicted", async () => {
	for (let i = 0; i < 50; i++)
		store.enqueue({
			kind: "agent_message",
			narratorId: "parent-root",
			sourceNarratorId: "sender-child",
			sourceToolCallId: `prior-${i}`,
			sourceAttempt: 1,
			sourceKey: "send",
			text: "prior",
			projectedByteSize: 5,
		});
	const result = await sendSubagentMessageDetailed(input());
	expect(result.targets.map((target) => target.status)).toEqual(["failed", "queued"]);
	expect(rows("parent-root")).toHaveLength(50);
	expect(rows("sibling-a")).toHaveLength(1);
});

test("child interrupt and primary foreign interrupt fail whole-call before enqueue", async () => {
	await expect(
		await captureWorkerRejectionThrower(
			sendSubagentMessageDetailed({ ...input(), doInterrupt: true }),
		),
	).toThrow();
	await expect(
		await captureWorkerRejectionThrower(
			sendSubagentMessageDetailed({
				...input("parent-root", ["sibling-a", "foreign-child"]),
				doInterrupt: true,
			}),
		),
	).toThrow();
	expect(rows()).toHaveLength(0);
});

test("same attempt fanout retry reuses each delivery and never re-interrupts child", async () => {
	const mixed = input();
	const first = await sendSubagentMessageDetailed(mixed);
	const repeated = await sendSubagentMessageDetailed(mixed);
	expect(repeated.targets.map((target) => target.deliveryId)).toEqual(
		first.targets.map((target) => target.deliveryId),
	);
	expect(rows()).toHaveLength(2);
	const controller = new AbortController();
	liveTurn("sibling-b", controller);
	const primary = { ...input("parent-root", ["sibling-b"]), doInterrupt: true };
	await sendSubagentMessageDetailed(primary);
	expect(controller.signal.aborted).toBe(true);
	const replacement = new AbortController();
	liveTurn("sibling-b", replacement);
	await sendSubagentMessageDetailed(primary);
	expect(replacement.signal.aborted).toBe(false);
});

test.each([false, true])(
	"urgent Send resumes once unless a later Stop cancels it (later Stop: %s)",
	async (laterStop) => {
		const owner = tryClaimExecution("sibling-b", "run");
		if (!owner) throw new Error("Expected an idle execution slot");
		const terminal = Promise.withResolvers<import("../agent-runtime/ownership").RunResult>();
		const controller = new AbortController();
		liveTurn("sibling-b", controller);
		const run = {
			startedAt: Date.now(),
			cancel: controller,
			timedOut: false,
			finalizing: false,
			terminal: terminal.promise,
		};
		setRunControl(owner, run);
		const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(true);
		try {
			const correction = { ...input("parent-root", ["sibling-b"]), doInterrupt: true };
			await sendSubagentMessageDetailed(correction);
			expect(controller.signal.aborted).toBe(true);
			expect(wake).not.toHaveBeenCalled();
			await sendSubagentMessageDetailed(correction);
			run.finalizing = true;
			const second = await sendSubagentMessageDetailed({
				...input("parent-root", ["sibling-b"]),
				doInterrupt: true,
			});
			expect(second.targets[0]?.interrupted).toBe(false);
			expect(rows("sibling-b")).toHaveLength(2);
			if (laterStop) {
				const { interruptNarrator } = await import("../narrator-session");
				interruptNarrator("sibling-b");
			}
			owner.release();
			terminal.resolve({
				started: true,
				output: "",
				finalText: "",
				hasError: false,
				interrupted: true,
				timedOut: false,
			});
			await terminal.promise;
			expect(wake).toHaveBeenCalledTimes(laterStop ? 0 : 1);
			if (!laterStop)
				expect(wake).toHaveBeenCalledWith("sibling-b", "en", {
					resumeStopped: ["error", "user_interrupt"],
					signal: expect.any(AbortSignal),
				});
			await sendSubagentMessageDetailed(correction);
			expect(wake).toHaveBeenCalledTimes(laterStop ? 0 : 1);
		} finally {
			inbox.cancelDeferredSendWake("sibling-b");
			wake.mockRestore();
			owner.release();
		}
	},
);

test("database failure at one recipient preserves before/after recipient successes", async () => {
	sqlite.exec(
		"CREATE TEMP TRIGGER reject_mixed_recipient BEFORE INSERT ON narrator_buffered_messages WHEN NEW.narrator_id = 'sibling-a' BEGIN SELECT RAISE(ABORT, 'recipient disk fault'); END",
	);
	try {
		const result = await sendSubagentMessageDetailed(
			input("sender-child", ["parent", "sibling-a", "sibling-b"]),
		);
		expect(result.targets.map((target) => target.status)).toEqual(["queued", "failed", "queued"]);
		expect(result.targets[1]?.error).toContain("recipient disk fault");
	} finally {
		sqlite.exec("DROP TRIGGER reject_mixed_recipient");
	}
	expect(rows()).toHaveLength(2);
});

test("retry after one archived recipient becomes eligible preserves previous successes", async () => {
	const request = input();
	request.onTargetsResolved = () => {
		db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "sibling-a")).run();
	};
	const first = await sendSubagentMessageDetailed(request);
	db.update(narrators).set({ status: "working" }).where(eq(narrators.id, "sibling-a")).run();
	request.onTargetsResolved = undefined;
	const second = await sendSubagentMessageDetailed(request);
	expect(first.targets.map((target) => target.status)).toEqual(["queued", "failed"]);
	expect(second.targets.map((target) => target.status)).toEqual(["queued", "queued"]);
	expect(second.targets[0]?.deliveryId).toBe(first.targets[0]?.deliveryId);
	expect(rows("parent-root")).toHaveLength(1);
	expect(rows("sibling-a")).toHaveLength(1);
});

test("parent aliases cannot be captured by a sibling title", async () => {
	db.update(narrators).set({ title: "parent" }).where(eq(narrators.id, "sibling-b")).run();
	const result = await sendSubagentMessageDetailed(input("sender-child", ["parent", "sibling-b"]));
	expect(result.targets.map((target) => target.id)).toEqual(["parent-root", "sibling-b"]);
	expect(rows()).toHaveLength(2);
});

test("missing or stale exact receipt never falls back to text/provider tool-use identity", async () => {
	const request = input();
	await sendSubagentMessageDetailed({ ...request, toolCallBinding: undefined });
	expect(rows()).toHaveLength(0);
	const stale = await sendSubagentMessageDetailed({
		...request,
		toolCallBinding: { toolCallId: request.toolCallBinding?.toolCallId ?? "missing", attempt: 2 },
	});
	expect(stale.targets.every((target) => target.status === "failed")).toBe(true);
	expect(rows()).toHaveLength(0);
});

function stopTarget(reason: "error" | "user_interrupt", id = "sibling-a") {
	db.update(narrators)
		.set({ status: "idle", lastStopReason: reason })
		.where(eq(narrators.id, id))
		.run();
}
test.each(["error", "user_interrupt"] as const)(
	"a new Send wakes a %s-stopped subagent just once, even from a sibling",
	async (reason) => {
		stopTarget(reason);
		const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(true);
		try {
			const request = input("sender-child", ["sibling-a"]);
			const first = await sendSubagentMessageDetailed(request);
			expect(first.targets[0]?.status).toBe("started");
			expect(wake).toHaveBeenCalledWith("sibling-a", "en", {
				resumeStopped: ["error", "user_interrupt"],
			});
			const replay = await sendSubagentMessageDetailed(request);
			expect(replay.targets[0]?.deliveryId).toBe(first.targets[0]?.deliveryId);
			expect(rows("sibling-a")).toHaveLength(1);
			expect(wake).toHaveBeenCalledTimes(1);
		} finally {
			wake.mockRestore();
		}
	},
);

test("task and receipt share ordinary deliveries; retries or parallel resolves cannot notify twice", async () => {
	const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(false);
	try {
		const request = { ...input("sender-child", ["sibling-a"]), task: "Compare two runs" };
		const first = await sendSubagentMessageDetailed(request);
		const taskId = first.targets[0]?.taskId;
		expect(taskId).toBeTruthy();
		expect(taskId).toBe(rows("sibling-a")[0]?.recipientMessageId ?? "missing");
		expect((await sendSubagentMessageDetailed(request)).targets[0]?.taskId).toBe(taskId);
		expect(db.select().from(agentMessageTasks).all()).toEqual([
			expect.objectContaining({ sourceInboxId: taskId, text: request.task, receiptInboxId: null }),
		]);
		await expect(
			await captureWorkerRejectionThrower(
				sendSubagentMessageDetailed({ ...input("sibling-b", []), resolve: taskId }),
			),
		).toThrow("not found");
		settingsModule.settings.outline.replaceSpec = true;
		await writeAgentSteps("sibling-a", [{ text: "compare", status: "doing" }]);
		wake.mockClear();
		const receipts = await Promise.all(
			[1, 2].map(() =>
				sendSubagentMessageDetailed({
					...input("sibling-a", []),
					message: "Result: B",
					resolve: taskId,
				}),
			),
		);
		expect(rows("sender-child")).toHaveLength(1);
		const receipt = rows("sender-child")[0]?.recipientMessageId;
		if (!receipt) throw new Error("Accepted receipt has no recipient message ID");
		expect(receipts.map((x) => x.targets[0]?.receiptMessageId)).toEqual([receipt, receipt]);
		expect(db.select().from(agentMessageTasks).all()[0]?.receiptInboxId).toBe(receipt);
		expect(wake).toHaveBeenCalledTimes(1);
		// The receipt takes the sender's step list with it.
		await drainCommunicationWork();
		expect((await readAgentSteps(["sibling-a"])).size).toBe(0);
	} finally {
		settingsModule.settings.outline.replaceSpec = false;
		wake.mockRestore();
	}
});

// Models that fill every optional parameter with "" could not send anything at all.
test("a blank task or resolve counts as not given, through dispatch and permission alike", async () => {
	const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(false);
	const send = (caller: string, args: Record<string, unknown>) => {
		const { toolUseId, toolCallBinding, signal, locale } = input(caller, []);
		return sendTool.execute(args, {
			narratorId: caller,
			currentToolUseId: toolUseId,
			toolCallBinding,
			signal,
			locale,
		} as Parameters<typeof sendTool.execute>[1]);
	};
	try {
		for (const [task, resolve] of [
			["", ""],
			["  ", "\n"],
			["", undefined],
			[undefined, ""],
		]) {
			const result = await send("sender-child", {
				id: "sibling-b",
				message: "Plain report",
				task,
				resolve,
			});
			expect(String(result.output)).toContain("Sent to");
			expect(result.isError).toBeFalsy();
		}
		expect(rows("sibling-b")).toHaveLength(4);
		expect(db.select().from(agentMessageTasks).all()).toHaveLength(0);

		const assigned = await send("sender-child", {
			id: "sibling-a",
			message: "",
			task: "Compare two runs",
			resolve: "",
		});
		expect(assigned.isError).toBeFalsy();
		const taskId = db.select().from(agentMessageTasks).all()[0]?.sourceInboxId;
		if (!taskId) throw new Error("Missing assigned task");

		const receipt = { id: "", message: "Result: B", task: "", resolve: taskId };
		const caller = db.select().from(narrators).where(eq(narrators.id, "sibling-a")).get();
		expect(await shouldAutoAllowSendWithinScope("sibling-a", caller, receipt)).toBe(true);
		expect((await send("sibling-a", receipt)).isError).toBeFalsy();
		expect(db.select().from(agentMessageTasks).all()[0]?.receiptInboxId).toBeTruthy();
	} finally {
		wake.mockRestore();
	}
});

test("rejected task and resolve calls say nothing was sent and what to change", async () => {
	const rejected = async (extra: { task?: string; resolve?: string }, targets: string[] = []) =>
		captureWorkerRejectionThrower(
			sendSubagentMessageDetailed({ ...input("sender-child", targets), ...extra }),
		);
	const both = await rejected({ task: "Compare runs", resolve: "task-1" }, ["sibling-a"]);
	for (const part of [
		"Nothing was sent",
		"To assign new work, keep task and omit resolve",
		"To report a finished task, keep resolve and omit task and every target",
		"For an ordinary message, omit both",
		"call Send again",
	])
		await expect(both).toThrow(part);
	const addressed = await rejected({ resolve: "task-1" }, ["sibling-a"]);
	for (const part of ["Nothing was sent", "omit id, ids, name and names", "call Send again"])
		await expect(addressed).toThrow(part);
	const unknown = await rejected({ resolve: "task-1" });
	for (const part of ["Nothing was sent", '"task-1" was not found', "Task ID", "call Send again"])
		await expect(unknown).toThrow(part);
	const oversized = await rejected({ task: "x".repeat(256 * 1024 + 1) }, ["sibling-a"]);
	for (const part of ["Nothing was sent", "256 KiB", "call Send again"])
		await expect(oversized).toThrow(part);
	expect(rows()).toHaveLength(0);
});

test("explicit discard retracts queued assignments and reopens unadopted receipts", async () => {
	const assign = () =>
		sendSubagentMessageDetailed({
			...input("sender-child", ["sibling-a"]),
			task: "Compare runs",
		});
	const first = await assign();
	const assignment = rows("sibling-a")[0];
	if (!assignment) throw new Error("Missing queued assignment");
	expect(await inbox.discardPendingAgentMessage("sibling-a", assignment.id, "discard")).toBe(true);
	expect(db.select().from(agentMessageTasks).all()).toHaveLength(0);
	await expect(
		await captureWorkerRejectionThrower(
			sendSubagentMessageDetailed({ ...input("sibling-a", []), resolve: first.targets[0]?.taskId }),
		),
	).toThrow("not found");

	const second = await assign();
	const taskId = second.targets[0]?.taskId;
	const resolved = await sendSubagentMessageDetailed({
		...input("sibling-a", []),
		resolve: taskId,
	});
	const receipt = rows("sender-child")[0];
	if (!receipt) throw new Error("Missing queued receipt");
	expect(await inbox.discardPendingAgentMessage("sender-child", receipt.id, "discard")).toBe(true);
	expect(db.select().from(agentMessageTasks).all()[0]?.receiptInboxId).toBeNull();
	const retried = await sendSubagentMessageDetailed({ ...input("sibling-a", []), resolve: taskId });
	const receiptId = retried.targets[0]?.receiptMessageId;
	if (!receiptId) throw new Error("Missing replacement receipt");
	expect(receiptId).not.toBe(resolved.targets[0]?.receiptMessageId);
	expect(db.select().from(agentMessageTasks).all()[0]?.receiptInboxId).toBe(receiptId);
});

test("an unsuccessful receipt insert leaves the original task open", async () => {
	const first = await sendSubagentMessageDetailed({
		...input("sender-child", ["sibling-a"]),
		task: "Compare runs",
	});
	const taskId = first.targets[0]?.taskId;
	sqlite.exec(
		"CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE OF receipt_inbox_id ON agent_message_tasks BEGIN SELECT RAISE(ABORT, 'receipt fault'); END",
	);
	try {
		const failed = await sendSubagentMessageDetailed({
			...input("sibling-a", []),
			resolve: taskId,
		});
		expect(failed.targets[0]?.status).toBe("failed");
		expect(rows("sender-child")).toHaveLength(0);
		expect(db.select().from(agentMessageTasks).all()[0]?.receiptInboxId).toBeNull();
	} finally {
		sqlite.exec("DROP TRIGGER reject_receipt");
	}
});

test("duplicate child-to-parent Send never wakes an idle parent again", async () => {
	getExecutionOwner("parent-root")?.release();
	db.update(narrators).set({ status: "idle" }).where(eq(narrators.id, "parent-root")).run();
	const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(true);
	try {
		const request = input("sender-child", ["parent"]);
		const first = await sendSubagentMessageDetailed(request);
		expect(first.targets[0]?.status).toBe("started");
		const repeated = await sendSubagentMessageDetailed(request);
		expect(wake).toHaveBeenCalledTimes(1);
		expect(repeated.targets[0]).toMatchObject({
			status: "queued",
			deliveryId: first.targets[0]?.deliveryId,
		});
		expect(rows("parent-root")).toHaveLength(1);
	} finally {
		wake.mockRestore();
	}
});

test("resume and model require control of the target: a child cannot steer its sibling", async () => {
	stopTarget("error");
	for (const extra of [{ resume: true }, { model: "test:other" }])
		await expect(
			await captureWorkerRejectionThrower(
				sendSubagentMessageDetailed({ ...input("sender-child", ["sibling-a"]), ...extra }),
			),
		).toThrow("not a direct child");
	expect(rows()).toHaveLength(0);
});

test("an accepted Send switches the child's model and announces it to an idle page", async () => {
	const visible = spyOn(settingsModule, "getSubagentVisibleModels").mockReturnValue([
		"test:model",
		"test:other",
	]);
	try {
		const result = await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-a"]),
			model: "test:other",
		});
		expect(result.targets[0]).toMatchObject({ status: "queued", model: "test:other" });
		expect(result.output).toContain("Model switched to test:other (applies from its next");
		expect(db.select().from(narrators).where(eq(narrators.id, "sibling-a")).get()?.model).toBe(
			"test:other",
		);
		expect(broadcasts).toContainEqual({
			narratorId: "sibling-a",
			type: "model_changed",
			model: "test:other",
		});
		await sendSubagentMessageDetailed({ ...input("parent-root", ["sibling-a"]), model: "parent" });
		expect(db.select().from(narrators).where(eq(narrators.id, "sibling-a")).get()?.model).toBe(
			"__parent__",
		);
	} finally {
		visible.mockRestore();
	}
});

test("a replayed Send cannot overwrite a later accepted model selection", async () => {
	const visible = spyOn(settingsModule, "getSubagentVisibleModels").mockReturnValue([
		"test:model",
		"test:other",
	]);
	try {
		const earlier = { ...input("parent-root", ["sibling-a"]), model: "test:model" };
		await sendSubagentMessageDetailed(earlier);
		await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-a"]),
			model: "test:other",
		});
		await sendSubagentMessageDetailed(earlier);

		expect(rows("sibling-a")).toHaveLength(2);
		expect(db.select().from(narrators).where(eq(narrators.id, "sibling-a")).get()?.model).toBe(
			"test:other",
		);
	} finally {
		visible.mockRestore();
	}
});

test("a model the delegator chose with Send survives every later run until it chooses again", async () => {
	const visible = spyOn(settingsModule, "getSubagentVisibleModels").mockReturnValue([
		"provA:m1",
		"provB:m2",
	]);
	const pools = settingsModule.settings.agent.subagentAllowedModels;
	const setPool = (models: string[]) => {
		settingsModule.settings.agent.subagentAllowedModels = {
			explore: [],
			plan: [],
			general: models,
		};
	};
	const modelOf = (id: string) =>
		db.select().from(narrators).where(eq(narrators.id, id)).get()?.model;
	const newRun = (id: string) => modelSwitch.reselectSubagentModelForNewRun(id, "sender-user");
	try {
		setPool(["provA:m1", "provB:m2"]);
		db.update(narrators).set({ model: "provA:m1" }).where(eq(narrators.id, "parent-root")).run();
		// Never chosen by anyone: still follows the delegator to its provider.
		db.update(narrators).set({ model: "provB:m2" }).where(eq(narrators.id, "sibling-b")).run();
		expect(await newRun("sibling-b")).toBe(true);
		expect(modelOf("sibling-b")).toBe("provA:m1");

		await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-a"]),
			model: "provB:m2",
		});
		for (let run = 0; run < 3; run++) {
			expect(await newRun("sibling-a")).toBe(false);
			expect(modelOf("sibling-a")).toBe("provB:m2");
		}

		// The pool still bounds an agent's choice after a person narrows it.
		setPool(["provA:m1"]);
		expect(await newRun("sibling-a")).toBe(true);
		expect(modelOf("sibling-a")).toBe("provA:m1");
		setPool(["provA:m1", "provB:m2"]);

		await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-a"]),
			model: "provB:m2",
		});
		await sendSubagentMessageDetailed({ ...input("parent-root", ["sibling-a"]), model: "parent" });
		expect(modelOf("sibling-a")).toBe("__parent__");
		// Following again leaves no trace of the earlier choice.
		db.update(narrators).set({ model: "provB:m2" }).where(eq(narrators.id, "sibling-a")).run();
		expect(await newRun("sibling-a")).toBe(true);
	} finally {
		settingsModule.settings.agent.subagentAllowedModels = pools;
		visible.mockRestore();
	}
});

test("only a newly enqueued Send records its switched model as chosen", async () => {
	const visible = spyOn(settingsModule, "getSubagentVisibleModels").mockReturnValue([
		"test:model",
		"test:other",
	]);
	const apply = modelSwitch.applySubagentModelSwitch;
	const applied = spyOn(modelSwitch, "applySubagentModelSwitch").mockImplementation(
		async (id, plan, options) => {
			expect(rows(id)).toHaveLength(1);
			await apply(id, plan, options);
			const row = db.select().from(narrators).where(eq(narrators.id, id)).get();
			expect(row?.model).toBe(plan.model);
			expect(row?.traits).toContain("model-assigned");
		},
	);
	try {
		const message = { ...input("parent-root", ["sibling-a"]), model: "test:other" };
		await sendSubagentMessageDetailed(message);
		await sendSubagentMessageDetailed(message);
		expect(applied).toHaveBeenCalledTimes(1);
		applied.mockClear();
		const previousModel = db
			.select()
			.from(narrators)
			.where(eq(narrators.id, "sibling-b"))
			.get()?.model;
		sqlite.exec(
			"CREATE TEMP TRIGGER reject_model_recipient BEFORE INSERT ON narrator_buffered_messages WHEN NEW.narrator_id = 'sibling-b' BEGIN SELECT RAISE(ABORT, 'recipient disk fault'); END",
		);
		const result = await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-b"]),
			model: "test:other",
		});
		expect(result.targets[0]?.status).toBe("failed");
		expect(applied).not.toHaveBeenCalled();
		expect(db.select().from(narrators).where(eq(narrators.id, "sibling-b")).get()?.model).toBe(
			previousModel,
		);
	} finally {
		sqlite.exec("DROP TRIGGER IF EXISTS reject_model_recipient");
		applied.mockRestore();
		visible.mockRestore();
	}
});

test("an unknown or out-of-pool model rejects the whole call before any write", async () => {
	const visible = spyOn(settingsModule, "getSubagentVisibleModels").mockReturnValue([
		"test:model",
		"test:pooled",
	]);
	const pools = settingsModule.settings.agent.subagentAllowedModels;
	const siblingModels = () =>
		db
			.select()
			.from(narrators)
			.all()
			.filter((row) => row.id.startsWith("sibling"))
			.map((row) => row.model);
	const before = siblingModels();
	try {
		await expect(
			await captureWorkerRejectionThrower(
				sendSubagentMessageDetailed({
					...input("parent-root", ["sibling-a", "sibling-b"]),
					model: "test:missing",
				}),
			),
		).toThrow("not available to subagents");
		settingsModule.settings.agent.subagentAllowedModels = {
			explore: [],
			plan: [],
			general: ["test:pooled"],
		};
		await expect(
			await captureWorkerRejectionThrower(
				sendSubagentMessageDetailed({
					...input("parent-root", ["sibling-a"]),
					model: "test:model",
				}),
			),
		).toThrow('not in the allowed "general" subagent model pool');
		expect(rows()).toHaveLength(0);
		expect(siblingModels()).toEqual(before);
		const allowed = await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-a"]),
			model: "test:pooled",
		});
		expect(allowed.targets[0]).toMatchObject({ status: "queued", model: "test:pooled" });
	} finally {
		settingsModule.settings.agent.subagentAllowedModels = pools;
		visible.mockRestore();
	}
});

test("restoring an archived target before delivery still requires steer", async () => {
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "sibling-b")).run();
	const turn = new AbortController();
	liveTurn("sibling-b", turn);
	tryClaimExecution("sibling-b", "run");
	const restore = () => {
		db.update(narrators).set({ status: "working" }).where(eq(narrators.id, "sibling-b")).run();
	};
	const denied = await sendSubagentMessageDetailed({
		...input("sender-child", ["sibling-b"]),
		doInterrupt: true,
		onTargetsResolved: restore,
	});
	expect(denied.targets.map((target) => target.status)).toEqual(["failed"]);
	expect(denied.targets[0]?.error).toContain("not a direct child");
	expect(turn.signal.aborted).toBe(false);
	expect(rows("sibling-b")).toHaveLength(0);

	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "sibling-b")).run();
	const allowed = await sendSubagentMessageDetailed({
		...input("parent-root", ["sibling-b"]),
		doInterrupt: true,
		onTargetsResolved: restore,
	});
	expect(allowed.targets[0]?.status).toBe("queued");
	expect(turn.signal.aborted).toBe(true);
	expect(rows("sibling-b")).toHaveLength(1);
});

test("an archived child's rejected model does not drop the live recipient", async () => {
	db.update(narrators)
		.set({
			status: "archived",
			runtimeRegistrationJson: delegationRegistration("parent-root", "explore"),
		})
		.where(eq(narrators.id, "sibling-b"))
		.run();
	const visible = spyOn(settingsModule, "getSubagentVisibleModels").mockReturnValue([
		"test:live-only",
		"test:explore-only",
	]);
	const pools = settingsModule.settings.agent.subagentAllowedModels;
	settingsModule.settings.agent.subagentAllowedModels = {
		explore: ["test:explore-only"],
		plan: [],
		general: ["test:live-only"],
	};
	try {
		const result = await sendSubagentMessageDetailed({
			...input("parent-root", ["sibling-a", "sibling-b"]),
			model: "test:live-only",
		});
		expect(result.targets.map((target) => [target.id, target.status])).toEqual([
			["sibling-a", "queued"],
			["sibling-b", "failed"],
		]);
		expect(result.targets[1]?.error).toContain("archived");
		expect(result.targets[0]).toMatchObject({ model: "test:live-only" });
		expect(rows("sibling-a")).toHaveLength(1);
		expect(rows("sibling-b")).toHaveLength(0);
	} finally {
		settingsModule.settings.agent.subagentAllowedModels = pools;
		visible.mockRestore();
	}
});

test("tool instructions expose mixed async destinations and deferred foreground parent semantics", () => {
	expect(sendTool.description).toContain("your parent, children, siblings or connected peers");
	expect(sendTool.description).toContain("never waits for a reply");
});
