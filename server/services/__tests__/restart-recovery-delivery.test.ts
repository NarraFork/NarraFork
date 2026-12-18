/** Restart admission belongs to the saved session/run, never its historic result destination. */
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

const realNarratorSession = { ...(await import("../narrator-session")) };
const resumed = mock(async (..._args: Parameters<typeof realNarratorSession.continueNarrator>) => ({
	ok: true,
}));
mock.module("../narrator-session", () => ({ ...realNarratorSession, continueNarrator: resumed }));
afterAll(() => {
	mock.module("../narrator-session", () => realNarratorSession);
	mock.module("../../db", () => realDbModule);
});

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
			runtimeRegistrationJson: {
				version: 1,
				run: {
					logicalRunId: RUN,
					deliverTo: { narratorId: PARENT, toolUseId: "tool-use-1", viaTask: true },
					principal: { userId: null },
				},
			},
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
	const recovery = registerRecoverySource(source);
	try {
		await restoreCarriedOrdinaryTargets(source, new Set());
	} finally {
		recovery.retire();
	}
}

beforeEach(() => {
	cleanDb(sqlite);
	resumed.mockClear();
});

afterEach(() => {
	cleanDb(sqlite);
});

describe("ordinary restart of an independent session", () => {
	test.each([
		["a legacy task for this run", { taskRunId: RUN }],
		["no task", { withTask: false }],
		["a task for a different run", { taskRunId: "another-run" }],
	] as const)("%s never redirects the resumed run to its caller", async (_label, options) => {
		await seed(options);
		await recover();
		expect(resumed.mock.calls).toEqual([
			[
				CHILD,
				"en",
				false,
				undefined,
				{
					entry: "restart_recovery",
					resumeRunId: RUN,
					recovered: true,
					recoveryObservation: expect.objectContaining({ id: CHILD, logicalRunId: RUN }),
				},
				undefined,
			],
		]);
	});
});
