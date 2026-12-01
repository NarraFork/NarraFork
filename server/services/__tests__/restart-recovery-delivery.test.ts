/**
 * Standalone restart recovery of a delegated run must keep delivering when that run is the
 * session's live background task.
 *
 * Recovery suppresses delivery so a caller's tool card is never written twice. A background task
 * projection is different: its row IS the destination, and only a delivered terminal settles it —
 * the narrator's background status, the task row and the parent's notice. Suppressing delivery
 * there left the row `running` forever with no reservation left to commit a terminal.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { backgroundTasks, narrators } from "../../db/schema";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const resumed: Array<{ narratorId: string; deliver: unknown }> = [];
const realNarratorSession = { ...(await import("../narrator-session")) };
mock.module("../narrator-session", () => ({
	...realNarratorSession,
	continueNarrator: async (
		narratorId: string,
		_locale: unknown,
		_reply: unknown,
		_user: unknown,
		run?: { deliver?: boolean },
	) => {
		resumed.push({ narratorId, deliver: run?.deliver });
		return { ok: true };
	},
}));
// The fixture's worker returns the raw registration column as text, which the real accessor
// rejects; this test only needs the destination, so supply it directly.
const realRuntimeSource = { ...(await import("../../lib/runtime-source")) };
mock.module("../../lib/runtime-source", () => ({
	...realRuntimeSource,
	runDeliverToOf: () => ({ narratorId: PARENT, toolUseId: "tool-use-1", viaTask: true }),
}));

const PARENT = "recovery-parent";
const CHILD = "recovery-child";
const RUN = "recovery-run";

const { registerRecoverySource } = await import("../recovery-handoff");
const { restoreCarriedOrdinaryTargets } = await import("../restart-recovery-service");

async function seed(options: { taskRunId?: string; withTask?: boolean } = {}): Promise<void> {
	const now = new Date().toISOString();
	await db.insert(narrators).values([
		{ id: PARENT, variant: "primary", status: "idle", createdAt: now, updatedAt: now },
		{
			id: CHILD,
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: PARENT,
			aclRootNarratorId: PARENT,
			policySourceNarratorId: PARENT,
			isBackground: true,
			backgroundStatus: "running",
			status: "working",
			logicalRunId: RUN,
			runtimeRegistrationJson: JSON.stringify({
				version: 1,
				run: {
					logicalRunId: RUN,
					deliverTo: { narratorId: PARENT, toolUseId: "tool-use-1", viaTask: true },
					principal: { userId: null },
				},
			}),
			createdAt: now,
			updatedAt: now,
		},
	]);
	if (options.withTask === false) return;
	await db.insert(backgroundTasks).values({
		id: CHILD,
		parentNarratorId: PARENT,
		type: "agent",
		subagentNarratorId: CHILD,
		logicalRunId: options.taskRunId ?? RUN,
		status: "running",
		startedAt: now,
		createdAt: now,
		updatedAt: now,
	});
}

async function recover(): Promise<void> {
	const source = {
		updateEpoch: `restart-delivery-${Math.random().toString(36).slice(2)}`,
		kind: "ordinary" as const,
		capturedAt: new Date().toISOString(),
		narrators: [{ narratorId: CHILD, locale: "en" as const }],
		pendingNarratorIds: [CHILD],
		logicalRuns: [{ narratorId: CHILD, logicalRunId: RUN }],
	};
	registerRecoverySource(source);
	await restoreCarriedOrdinaryTargets(source, new Set());
}

beforeEach(() => {
	cleanDb(sqlite);
	resumed.length = 0;
});

afterEach(() => {
	cleanDb(sqlite);
});

describe("recovery of a run projected as a background task", () => {
	test("keeps delivery so the projection can settle", async () => {
		await seed();

		await recover();

		expect(resumed).toEqual([{ narratorId: CHILD, deliver: true }]);
	});

	test("suppresses delivery for a run that owns no background task", async () => {
		await seed({ withTask: false });

		await recover();

		expect(resumed).toEqual([{ narratorId: CHILD, deliver: false }]);
	});

	test("suppresses delivery when the running task belongs to another run", async () => {
		await seed({ taskRunId: "another-run" });

		await recover();

		expect(resumed).toEqual([{ narratorId: CHILD, deliver: false }]);
	});
});
