/**
 * send-parent-auto-allow.test.ts — subagent → parent Send must auto-allow.
 *
 * Regression: `resolveSendTargetsForPermission` returned [] when the destination
 * was the team parent (primary), so `shouldAutoAllowSendWithinScope` always
 * failed for progress reports and replyTo answers. Those Sends sat in
 * `pending` with null execution_started_at, parent Agent/await leases never
 * drained, and planned updates blocked on work that would never finish.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { backgroundTasks, narrators } from "../../db/schema";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const { shouldAutoAllowSendWithinScope } = await import("../narrator-permission");
const { resolveSubagentTargets } = await import("../agent-communication");

const PARENT = "auto-allow-parent";

/** Relations a delegation stores when it is created. */
function delegated(parent: string, pool = "general") {
	return {
		policySourceNarratorId: parent,
		runtimeRegistrationJson: delegationRegistration(parent, pool),
	};
}
const CHILD = "auto-allow-child";
const SIBLING = "auto-allow-sibling";
const PRIVILEGED = "auto-allow-privileged";

afterAll(async () => {
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

beforeEach(async () => {
	cleanDb(sqlite);
	const now = "2026-09-21T00:00:00.000Z";
	await db.insert(narrators).values([
		{
			id: PARENT,
			variant: "primary",
			type: "primary",
			permissionMode: "bypassPermissions",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: CHILD,
			variant: "subagent:explore",
			type: "subagent",
			parentNarratorId: PARENT,
			...delegated(PARENT, "explore"),
			permissionMode: "default",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: SIBLING,
			variant: "subagent:general",
			type: "subagent",
			parentNarratorId: PARENT,
			...delegated(PARENT),
			permissionMode: "default",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: PRIVILEGED,
			variant: "subagent:general",
			type: "subagent",
			parentNarratorId: PARENT,
			...delegated(PARENT),
			permissionMode: "bypassPermissions",
			createdAt: now,
			updatedAt: now,
		},
	]);
});

afterEach(() => {
	cleanDb(sqlite);
});

async function child() {
	const row = await db.query.narrators.findFirst({ where: (t, { eq }) => eq(t.id, CHILD) });
	if (!row) throw new Error("child narrator missing");
	return row;
}

describe("subagent → parent Send auto-allow", () => {
	test('Send({ id: "parent" }) is always in scope for a child', async () => {
		const caller = await child();
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, { id: "parent", message: "hi" }),
		).toBe(true);
		expect(await shouldAutoAllowSendWithinScope(CHILD, caller, { id: "main", message: "hi" })).toBe(
			true,
		);
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, { id: PARENT, message: "report" }),
		).toBe(true);
	});

	test("blank task and resolve do not turn a report to the parent into an approval", async () => {
		const caller = await child();
		for (const blank of ["", "  "])
			expect(
				await shouldAutoAllowSendWithinScope(CHILD, caller, {
					id: "parent",
					message: "report",
					task: blank,
					resolve: blank,
				}),
			).toBe(true);
	});

	test("parent auto-allow holds even when parent has a higher permission rank", async () => {
		const caller = await child();
		// parent is bypassPermissions (rank 4), child is default (rank 2). Rank-only
		// comparison would refuse; parent delivery must still auto-allow.
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, { id: "parent", message: "x" }),
		).toBe(true);
	});

	test("equal-rank sibling still auto-allows; higher-rank sibling does not", async () => {
		const caller = await child();
		expect(await shouldAutoAllowSendWithinScope(CHILD, caller, { id: SIBLING, message: "x" })).toBe(
			true,
		);
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, { id: PRIVILEGED, message: "x" }),
		).toBe(false);
	});

	test("mixed parent + equal-rank sibling auto-allows; parent + higher-rank sibling does not", async () => {
		const caller = await child();
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, {
				ids: ["parent", SIBLING],
				message: "x",
			}),
		).toBe(true);
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, {
				ids: ["parent", PRIVILEGED],
				message: "x",
			}),
		).toBe(false);
	});

	test("alias reassignment approves the agent Send will deliver to", async () => {
		const now = "2026-09-21T00:00:00.000Z";
		const later = "2026-09-22T00:00:00.000Z";
		await db.insert(narrators).values([
			{
				id: "owner-current",
				variant: "subagent:general",
				type: "subagent",
				parentNarratorId: PARENT,
				...delegated(PARENT),
				permissionMode: "bypassPermissions",
				title: "Review",
				titleSlug: "review",
				aliasSelector: "review",
				traits: ["subagent-alias:review"],
				status: "idle",
				createdAt: now,
				updatedAt: now,
			},
			{
				id: "owner-former",
				variant: "subagent:general",
				type: "subagent",
				parentNarratorId: PARENT,
				...delegated(PARENT),
				permissionMode: "default",
				title: "Review",
				titleSlug: "review",
				aliasSelector: "review-2",
				traits: ["subagent-alias:review-2"],
				status: "idle",
				createdAt: later,
				updatedAt: later,
			},
		]);
		await db.insert(backgroundTasks).values({
			id: "former-task",
			parentNarratorId: PARENT,
			type: "agent",
			status: "completed",
			alias: "review",
			subagentNarratorId: "owner-former",
			startedAt: later,
			createdAt: later,
			updatedAt: later,
		});
		const caller = await child();
		const parent = await db.query.narrators.findFirst({
			where: (t, { eq }) => eq(t.id, PARENT),
		});
		if (!parent) throw new Error("parent narrator missing");
		const delivered = await resolveSubagentTargets({ callerNarratorId: CHILD, id: "review" });
		expect(delivered.map((target) => target.id)).toEqual(["owner-current"]);
		expect(
			await shouldAutoAllowSendWithinScope(CHILD, caller, { id: "review", message: "x" }),
		).toBe(false);
		expect(
			await shouldAutoAllowSendWithinScope(PARENT, parent, { id: "review", message: "x" }),
		).toBe(true);
	});

	test("missing caller or empty message targets do not auto-allow", async () => {
		expect(await shouldAutoAllowSendWithinScope(CHILD, null, { id: "parent", message: "x" })).toBe(
			false,
		);
		const caller = await child();
		expect(await shouldAutoAllowSendWithinScope(CHILD, caller, { message: "x" })).toBe(false);
	});
});
