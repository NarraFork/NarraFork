import { describe, expect, test } from "bun:test";
import { ApiError } from "@frontend/lib/api";
import type {
	WorktreeRemovalPlan,
	WorktreeRemovalReconcileRequest,
	WorktreeRemovalReconcileResult,
	WorktreeRemovalRequest,
	WorktreeRemovalResult,
} from "@shared/narrator-worktrees";
import { removalBlockers, WorktreeRemovalFlow } from "./worktree-removal-flow";

const result = (outcome: WorktreeRemovalResult["outcome"]): WorktreeRemovalResult => ({
	outcome,
	worktree: null,
	effects: {
		relocated: 0,
		archivedSubagents: 0,
		cancelledTasks: 0,
		closedBrowsers: 0,
		closedTerminals: 0,
		prunedRegistrations: 0,
		removedTreeSnapshots: 0,
	},
	relocatedTo: null,
});

const plan = (patch: Partial<WorktreeRemovalPlan> = {}): WorktreeRemovalPlan => ({
	status: "ready",
	digest: "a".repeat(64),
	expectedRevision: 7,
	worktree: {
		path: "/repo/.worktrees/feature",
		branch: "refs/heads/feature",
		head: null,
		detached: false,
		locked: false,
		prunable: false,
		mode: "remove",
		pruneSiblings: 0,
		present: true,
		registered: true,
		registrationId: "registration",
		state: "ready",
		dirty: false,
		dirtyFileCount: 0,
		dirtyExact: true,
		unreachableCommits: 0,
	},
	dependents: [],
	inventory: {
		backgroundTasks: 0,
		browserSessions: 0,
		terminals: 0,
		containers: 0,
		volumeSnapshots: 0,
		treeSnapshots: 0,
	},
	blockers: [],
	confirmations: [],
	relocateTo: "/repo",
	...patch,
});

function harness(options: {
	plans: (WorktreeRemovalPlan | Error | Promise<WorktreeRemovalPlan>)[];
	failRemoval?: unknown;
	removalResult?: WorktreeRemovalResult;
	reconciliation?: WorktreeRemovalReconcileResult | Error;
	archiveError?: unknown;
}) {
	const removals: WorktreeRemovalRequest[] = [];
	const checks: WorktreeRemovalReconcileRequest[] = [];
	const archived: string[] = [];
	let index = 0;
	const flow = new WorktreeRemovalFlow(
		{
			plan: async () => {
				const next = options.plans[Math.min(index++, options.plans.length - 1)];
				if (!next) throw new Error("no plan");
				if (next instanceof Error) throw next;
				return next;
			},
			remove: async (input) => {
				removals.push(input);
				if (options.failRemoval) throw options.failRemoval;
				return options.removalResult ?? result("removed");
			},
			reconcile: async (input) => {
				checks.push(input);
				if (options.reconciliation instanceof Error) throw options.reconciliation;
				return options.reconciliation ?? { outcome: "restored" };
			},
			archive: async (id) => {
				if (options.archiveError) throw options.archiveError;
				archived.push(id);
			},
		},
		() => {},
		{ workspaceKey: "workspace", path: "/repo/.worktrees/feature" },
	);
	return { flow, reads: () => index, checks, removals: () => removals, archived: () => archived };
}

describe("worktree removal flow", () => {
	test("submits only after every confirmation the plan asks for", async () => {
		const dirty = plan({ confirmations: ["force"] });
		dirty.worktree = {
			...dirty.worktree,
			head: "a".repeat(40),
			dirty: true,
			dirtyFileCount: 2,
			unreachableCommits: 1,
		};
		const { flow, removals } = harness({ plans: [dirty] });
		await flow.load();
		expect(flow.canSubmit).toBe(false);
		expect(flow.outstanding).toEqual(["force"]);
		flow.toggle("force", true);
		expect(flow.canSubmit).toBe(true);
		await flow.submit();
		expect(removals()).toEqual([
			{
				expectedRevision: 7,
				force: true,
				// The confirmation carries exactly the loss the plan showed.
				confirmedLoss: {
					head: "a".repeat(40),
					dirtyFileCount: 2,
					unreachableCommits: 1,
					digest: dirty.digest,
				},
				planDigest: dirty.digest,
				path: plan().worktree.path,
				workspaceKey: "workspace",
			},
		]);
		expect(flow.state.step).toBe("done");
	});

	test("ignores a confirmation the plan did not ask for", async () => {
		const { flow } = harness({ plans: [plan()] });
		await flow.load();
		flow.toggle("force", true);
		expect(flow.state.confirmed).toEqual([]);
		expect(flow.canSubmit).toBe(true);
	});

	test("never submits a blocked plan, even with confirmations", async () => {
		const { flow, removals } = harness({
			plans: [
				plan({
					status: "blocked",
					blockers: [
						{
							code: "WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED",
							params: { count: 1 },
							dependents: [
								{ id: "other", title: "Other", status: "idle", kind: "primary", running: false },
							],
						},
					],
					confirmations: ["force"],
				}),
			],
		});
		await flow.load();
		flow.toggle("force", true);
		expect(flow.canSubmit).toBe(false);
		expect(flow.blockingDependents.map((dependent) => dependent.id)).toEqual(["other"]);
		await flow.submit();
		expect(removals()).toEqual([]);
		expect(removalBlockers(flow.state.plan)[0]?.code).toBe(
			"WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED",
		);
	});

	test("archiving a blocker re-reads the plan and drops the stale confirmation", async () => {
		const { flow, archived } = harness({
			plans: [plan({ confirmations: ["force"] }), plan({ confirmations: [] })],
		});
		await flow.load();
		flow.toggle("force", true);
		await flow.archiveDependent("other");
		expect(archived()).toEqual(["other"]);
		expect(flow.state.confirmed).toEqual([]);
		expect(flow.state.plan?.confirmations).toEqual([]);
	});

	test("a refused removal adopts the plan the server sent", async () => {
		const fresh = plan({
			status: "blocked",
			blockers: [{ code: "WORKTREE_REMOVAL_BUSY" }],
		});
		const { flow } = harness({
			plans: [plan()],
			failRemoval: new ApiError("Worktree removal is blocked", 409, { details: { plan: fresh } }),
		});
		await flow.load();
		const submitted = await flow.submit();
		expect(submitted).toBeUndefined();
		expect(flow.state.plan).toBe(fresh);
		expect(flow.state.error).toBe("Worktree removal is blocked");
		expect(flow.state.busy).toBe(false);
	});

	test("same counts with a different digest require fresh ticks, including hidden files", async () => {
		const seen = plan({ confirmations: ["force", "acknowledgeUnregistered", "ignored"] });
		const changed = { ...seen, digest: "b".repeat(64) };
		const { flow, removals } = harness({ plans: [seen, { ...seen }, changed] });
		await flow.load();
		for (const item of seen.confirmations) flow.toggle(item, true);
		await flow.load();
		expect(flow.canSubmit).toBe(true);
		await flow.load();
		expect(flow.state.confirmed).toEqual([]);
		flow.toggle("acknowledgeUnregistered", true);
		flow.toggle("force", true);
		await flow.submit();
		expect(removals()).toHaveLength(0);
		flow.toggle("ignored", true);
		await flow.submit();
		expect(removals()[0]).toMatchObject({
			acknowledgeIgnored: true,
			acknowledgeUnregistered: true,
			planDigest: changed.digest,
			confirmedLoss: { digest: changed.digest },
		});
	});

	test("a failed submit goes directly to preflight, retains the failure, and never replays", async () => {
		const wait = Promise.withResolvers<WorktreeRemovalPlan>();
		const effects = { ...result("failed").effects, closedTerminals: 2 };
		const { flow, reads, removals } = harness({
			plans: [plan({ confirmations: ["ignored"] }), wait.promise],
			failRemoval: new ApiError("Git rejected removal", 409, {
				code: "WORKTREE_REMOVAL_FAILED",
				details: { plan: plan(), effects },
			}),
		});
		await flow.load();
		flow.toggle("ignored", true);
		const submitted = flow.submit();
		await Promise.resolve();
		expect(reads()).toBe(2);
		expect(flow.state).toMatchObject({ step: "plan", busy: true, confirmed: [], effects });
		expect(flow.state.plan).toBeUndefined();
		await flow.submit();
		await flow.load();
		wait.resolve(plan({ confirmations: ["ignored"] }));
		await submitted;
		expect(flow.state).toMatchObject({
			step: "idle",
			busy: false,
			error: "Git rejected removal",
			errorCode: "WORKTREE_REMOVAL_FAILED",
			effects,
		});
		expect(flow.canSubmit).toBe(false);
		expect(reads()).toBe(2);
		expect(removals()).toHaveLength(1);
	});

	test("a failed response followed by a failed refresh cannot use the old ready plan", async () => {
		const { flow, removals } = harness({
			plans: [plan(), new Error("preflight unavailable"), plan({ digest: undefined }), plan()],
			removalResult: {
				...result("failed"),
				error: { code: "FAILED", message: "original refusal" },
			},
		});
		await flow.load();
		expect(await flow.submit()).toBeUndefined();
		expect(flow.state).toMatchObject({
			step: "idle",
			busy: false,
			error: "original refusal",
			refreshError: { error: "preflight unavailable" },
		});
		expect(flow.state.plan).toBeUndefined();
		await flow.submit();
		await flow.load();
		await flow.submit();
		expect(removals()).toHaveLength(1);
		await flow.load();
		expect(flow.canSubmit).toBe(true);
	});

	test("a failed manual refresh discards the last plan and confirmations", async () => {
		const { flow } = harness({ plans: [plan({ confirmations: ["force"] }), new Error("offline")] });
		await flow.load();
		flow.toggle("force", true);
		await flow.load();
		expect(flow.state.error).toBe("offline");
		expect(flow.state.confirmed).toEqual([]);
		expect(flow.state.plan).toBeUndefined();
		expect(flow.canSubmit).toBe(false);
	});

	test("explicit reconciliation never deletes; a finalized retirement cannot be resubmitted", async () => {
		const { flow, reads, checks, removals } = harness({
			plans: [plan({ recovery: "pending", status: "blocked" })],
			reconciliation: { outcome: "finalized" },
		});
		await flow.load();
		expect(checks).toHaveLength(0);
		await flow.reconcile();
		expect(checks).toEqual([
			{ workspaceKey: "workspace", path: plan().worktree.path, expectedRevision: 7 },
		]);
		expect(flow.state).toMatchObject({ step: "done", busy: false, reconciled: "finalized" });
		await flow.submit();
		await flow.load();
		expect(reads()).toBe(1);
		expect(removals()).toHaveLength(0);
	});

	test("an archive failure keeps the plan and reports the reason", async () => {
		const { flow } = harness({ plans: [plan()], archiveError: new Error("denied") });
		await flow.load();
		await flow.archiveDependent("other");
		expect(flow.state.error).toBe("denied");
		expect(flow.state.plan?.status).toBe("ready");
	});
});
