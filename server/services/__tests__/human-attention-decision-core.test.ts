import { describe, expect, test } from "bun:test";
import type { HumanAttentionItem } from "@shared/human-attention";
import {
	attentionRevision,
	HUMAN_ATTENTION_QUICK_PLAN_BYTES,
	humanAttentionDecisionSchema,
	pendingQuickDecision,
	permissionQuickDecision,
	withAttentionDecision,
} from "../human-attention-decision";
import type { PendingPermission } from "../narrator-session-state";
import { conditionalOutlineStore } from "../outline/conditional-decision";
import {
	type OutlineBlockMeta,
	type OutlineCommitPlan,
	type OutlinePendingDecision,
	type OutlinePendingHead,
	OutlineStaleWriteError,
	type OutlineStore,
} from "../outline/store/port";

const item: HumanAttentionItem = {
	id: "permission:request",
	kind: "plan_approval",
	source: "permission",
	requestId: "request",
	toolCallId: "request",
	toolName: "ExitPlanMode",
	narratorId: "session",
	narratorTitle: "Secret /private/title",
	parentNarratorId: null,
	rootNarratorId: null,
	createdAt: "2026-12-01",
	blocking: true,
	canAct: true,
	summary: "secret",
};
function pending(input: Record<string, unknown> = { plan: "Frozen plan" }): PendingPermission {
	return {
		input,
		narratorId: "session",
		toolName: "ExitPlanMode",
		toolUseId: "tool-use",
		cwd: "/private",
		locale: "en",
		planSource: { kind: "inline" },
		signal: new AbortController().signal,
		broadcastTargetId: "session",
		resolve: () => {},
		cleanup: () => {},
	};
}
const root = {
	id: "root",
	spaceId: "space",
	pageId: "page",
	sid: "Root1234",
	parentId: "page",
	orderKey: "a",
	contentHash: "hash",
	alias: null,
	askJson: null,
	versionSeq: 10,
	deleted: false,
	inProcess: true,
	taskJson: { status: "todo", plan: { state: "planning", by: "session", round: 0, baseSeq: 1 } },
} as OutlineBlockMeta;
function outlinePending() {
	return pending({
		mode: "outline",
		plan: "Secret /private/plan\nAPI_KEY=secret\u202e",
		_planRoot: {
			blockId: "root",
			spaceId: "space",
			pageId: "page",
			address: "secret/Root1234",
			title: "Secret",
			round: 1,
		},
		_planSeq: 10,
		_planBaseSeq: 1,
		_planDiff: { counts: { added: 2, text: 1, task: 0, moved: 0, removed: 0 } },
	});
}

async function conflict(promise: Promise<unknown>) {
	const error = await promise.catch((error: unknown) => error);
	expect(error).toMatchObject({ statusCode: 409, code: "HUMAN_ATTENTION_DECISION_CONFLICT" });
}

function atomicStore() {
	const state = { seq: 10, rev: 2, open: true, writes: 0, unsafeCalls: 0 };
	const apply = (plan: {
		spaceId: string;
		seq: number;
		pending?: { decide?: { expectRev: number } };
	}) => {
		if (
			plan.spaceId !== "space" ||
			plan.seq !== state.seq ||
			!state.open ||
			(plan.pending?.decide && plan.pending.decide.expectRev !== state.rev)
		)
			throw new OutlineStaleWriteError(plan.spaceId, plan.seq);
		state.writes++;
		state.open = false;
	};
	const store = {
		async getSpace(id: string) {
			return { id, nextSeq: state.seq };
		},
		async applyCommit(plan: OutlineCommitPlan) {
			apply(plan);
			state.seq++;
		},
		async applyPending(plan: {
			spaceId: string;
			seq: number;
			pending: { decide?: { expectRev: number } };
		}) {
			apply(plan);
		},
		async decidePending() {
			state.unsafeCalls++;
			return true;
		},
	} as unknown as OutlineStore;
	return { state, store };
}
const commit = (rev = 2) =>
	({
		spaceId: "space",
		seq: 10,
		pending: { decide: { id: "proposal", expectRev: rev } },
	}) as OutlineCommitPlan;

describe("Human attention conditional protocol core", () => {
	test("accepts only the exact JSON protocol and lowercase hex lengths", () => {
		const valid = {
			verb: "approvePlan" as const,
			revision: "a".repeat(64),
			operationId: "b".repeat(32),
		};
		expect(humanAttentionDecisionSchema.parse(valid)).toEqual(valid);
		for (const invalid of [
			{ ...valid, compactAfter: true },
			{ ...valid, decision: "allow" },
			{ ...valid, revision: "A".repeat(64) },
			{ ...valid, operationId: "b".repeat(31) },
			{ ...valid, verb: "allow" },
			null,
		])
			expect(humanAttentionDecisionSchema.safeParse(invalid).success).toBe(false);
	});

	test("uses deterministic, framed and irreversible-looking SHA256 revisions", () => {
		const hash = attentionRevision(["person", "object", 1, "secret"]);
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(attentionRevision(["person", "object", 1, "secret"])).toBe(hash);
		expect(attentionRevision(["ab", "c"])).not.toBe(attentionRevision(["a", "bc"]));
		expect(attentionRevision([1])).not.toBe(attentionRevision(["1"]));
	});

	test("binds a frozen inline plan to person, object and exact content without leaking content", () => {
		const p = pending({ plan: "API_KEY=secret /private/file\u202e" });
		const quick = permissionQuickDecision(item, p, "person");
		expect(quick?.verb).toBe("approvePlan");
		expect(quick?.summary.length).toBeGreaterThan(0);
		expect(quick?.summary.length).toBeLessThanOrEqual(120);
		expect(quick?.summary).not.toMatch(/API_KEY|secret|private|\p{Cc}|\p{Cf}/u);
		expect(permissionQuickDecision(item, p, "other")?.revision).not.toBe(quick?.revision);
		expect(
			permissionQuickDecision({ ...item, id: "permission:other" }, p, "person")?.revision,
		).not.toBe(quick?.revision);
		p.input.plan = "Changed";
		expect(permissionQuickDecision(item, p, "person")?.revision).not.toBe(quick?.revision);
	});

	test("only views files, unknown sources, ordinary permissions, active reviews and oversized plans", () => {
		const p = pending();
		for (const changed of [
			{ ...p, planSource: undefined },
			{
				...p,
				planSource: {
					kind: "file" as const,
					path: "/private",
					resolvedPath: "/private",
					custom: false,
				},
			},
			{ ...p, planReflectionRunning: true },
			{ ...p, planModeSoftDeny: true },
			pending({ plan: "x".repeat(HUMAN_ATTENTION_QUICK_PLAN_BYTES + 1) }),
			pending({ plan: "text", _planReview: { count: 1 } }),
		])
			expect(permissionQuickDecision(item, changed, "person")).toBeUndefined();
		expect(permissionQuickDecision({ ...item, canAct: false }, p, "person")).toBeUndefined();
		expect(
			permissionQuickDecision({ ...item, kind: "permission", toolName: "Bash" }, p, "person"),
		).toBeUndefined();
	});

	test("only offers an unchanged, unlocked, unreviewed outline draft with generated counts", () => {
		const p = outlinePending();
		const quick = permissionQuickDecision(item, p, "person", { nextSeq: 11, root });
		expect(quick?.verb).toBe("executeDraft");
		expect(quick?.summary).toContain("第1版 · 3处变更");
		expect(quick?.summary).not.toMatch(/Secret|private|API_KEY|\p{Cc}|\p{Cf}/u);
		expect(permissionQuickDecision(item, p, "person", { nextSeq: 12, root })).toBeUndefined();
		expect(
			permissionQuickDecision(item, p, "person", { nextSeq: 11, root: { ...root, deleted: true } }),
		).toBeUndefined();
		p.input._planReview = { count: 1 };
		expect(permissionQuickDecision(item, p, "person", { nextSeq: 11, root })).toBeUndefined();
	});

	test("uses proposal operation counts and version, not secret summaries or unrelated counters", () => {
		const row = {
			id: "proposal",
			spaceId: "space",
			pageId: "page",
			rootBlockId: "root",
			rev: 2,
			opCount: 3,
			updatedAt: "same",
			summary: "secret /private",
			requestedByJson: {},
		} as OutlinePendingHead;
		const quick = pendingQuickDecision(row, "person", 10);
		expect(quick.summary).toContain("3项操作");
		expect(quick.summary).not.toMatch(/secret|private/);
		expect(pendingQuickDecision({ ...row, summary: "Other hidden text" }, "person", 10)).toEqual(
			quick,
		);
		expect(pendingQuickDecision({ ...row, rev: 3 }, "person", 10).revision).not.toBe(
			quick.revision,
		);
		expect(pendingQuickDecision(row, "other", 10).revision).not.toBe(quick.revision);
	});

	test("rejects concurrent operations rather than queuing or replaying them", async () => {
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let effects = 0;
		const first = withAttentionDecision("same", async () => {
			effects++;
			await hold;
		});
		await conflict(
			withAttentionDecision("same", async () => {
				effects++;
			}),
		);
		release();
		await first;
		expect(effects).toBe(1);
	});

	test("carries exact sequence and pending rev conditions into the atomic commit", async () => {
		const { store, state } = atomicStore();
		const guarded = conditionalOutlineStore(
			store,
			"space",
			{ nextSeq: 10 },
			{ id: "proposal", rev: 2 },
		);
		await guarded.applyCommit(commit());
		expect(state.writes).toBe(1);
		await conflict(guarded.applyCommit(commit()));
		expect(state.writes).toBe(1);
	});

	test("refuses changes occurring after its outer check but before the atomic write", async () => {
		for (const kind of ["sequence", "proposal"] as const) {
			const { store, state } = atomicStore();
			const guarded = conditionalOutlineStore(
				store,
				"space",
				{
					nextSeq: 10,
					assertStillAllowed: async () => {
						if (kind === "sequence") state.seq++;
						else state.rev++;
					},
				},
				{ id: "proposal", rev: 2 },
			);
			await conflict(guarded.applyCommit(commit()));
			expect(state.writes).toBe(0);
		}
	});

	test("checks the same atomic counter for no-op confirmations, never the old rev-only route", async () => {
		const { store, state } = atomicStore();
		const guarded = conditionalOutlineStore(
			store,
			"space",
			{ nextSeq: 10 },
			{ id: "proposal", rev: 2 },
		);
		const decision = { id: "proposal", expectRev: 2 } as OutlinePendingDecision;
		expect(await guarded.decidePending(decision)).toBe(true);
		expect(state.writes).toBe(1);
		expect(state.unsafeCalls).toBe(0);
		await conflict(guarded.decidePending(decision));
	});
});
