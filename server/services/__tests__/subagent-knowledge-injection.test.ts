/**
 * Point-A passive knowledge injection for SUBAGENTS.
 *
 * The gap this covers: point B (tool output) always ran for subagents through `loop.ts`,
 * while point A (the incoming text) was primary-only. A subagent that is typed at on its
 * own page, or `Send`-messaged by its parent or a sibling, receives text nobody has
 * scanned.
 *
 * These are SECURITY tests first. The injected hint carries entry titles and body
 * excerpts, so resolving it under the wrong identity is a disclosure, not a UX bug. The
 * three properties pinned here:
 *
 *   1. an authorized acting user receives the classified entry;
 *   2. an UNAUTHORIZED user does not — dual-axis ACL still applies through this path;
 *   3. NO acting user injects nothing at all, rather than degrading to the anonymous
 *      public baseline.
 *
 * Plus the decision this path had to make: an agent-to-agent message IS scanned, under
 * the acting human's permissions and never the sending agent's.
 *
 * Runs against a real isolated DB under a temp NARRAFORK_HOME (ACL + grant aggregation +
 * the keyword matcher all exercised for real). No `mock.module`: the seams used here are
 * ordinary arguments, and Bun's module mocks are process-wide.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { knowledgeGrantRows } from "../../../tests/fixtures/knowledge-grants";
import { historyStrings, sentHistory } from "../../../tests/fixtures/model-input";
import { insertToolCalls } from "../../../tests/tool-output";
import { db } from "../../db";
import {
	aclGrants,
	knowledgeTags,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import { projectSenderText } from "../../lib/agent/sender-projection";
import { generateId } from "../../lib/id";
import { settings } from "../../lib/settings";
import { getExecutionOwner } from "../agent-runtime/ownership";
import { startNarratorRun } from "../agent-runtime/run";
import { knowledgeBranchService } from "../knowledge-branch-service";
import { knowledgeService } from "../knowledge-service";
import { clearBufferedMessages, enqueueBufferedMessage } from "../narrator-buffer";
import * as narratorExecutor from "../narrator-executor";
import { closePrefixSnapshotStore } from "../narrator-prefix-snapshots";
import { narratorService } from "../narrator-service";
import { resumeBufferedMessagesIfIdle } from "../narrator-session";
import { activeNarrators } from "../narrator-session-state";
import {
	getSubagentKnowledgeCycle,
	resolveInjectionUserId,
	scanSubagentTextForKnowledge,
} from "../subagent-knowledge-injection";

const TAG = Date.now();

/** Keyword on a CLASSIFIED entry: only a cleared + compartmented user may see it. */
const SECRET_KW = `subsecretkw${TAG}`;
/** Keyword on an unclassified entry: any resolvable user may see it. */
const PUBLIC_KW = `subpublickw${TAG}`;

let collectionId: string;
let clearedUserId: string; // confidential clearance + the compartment tag
let unclearedUserId: string; // no grants at all
let compartmentTagId: string;
let secretEntryId: string;
let publicEntryId: string;

/** A subagent narrator id + its parent, both real rows so service lookups succeed. */
let subagentId: string;
let parentNarratorId: string;

function nowIso(): string {
	return new Date().toISOString();
}

async function makeUser(label: string): Promise<string> {
	const id = generateId();
	await db.insert(users).values({
		id,
		username: `${label}-${TAG}-${generateId(4)}`,
		passwordHash: "x",
		role: "user",
		createdAt: nowIso(),
	});
	return id;
}

async function makeNarrator(): Promise<string> {
	const id = generateId();
	await db.insert(narrators).values({ id, createdAt: nowIso(), updatedAt: nowIso() });
	return id;
}

beforeAll(async () => {
	clearedUserId = await makeUser("sub-cleared");
	unclearedUserId = await makeUser("sub-uncleared");
	subagentId = await makeNarrator();
	parentNarratorId = await makeNarrator();

	compartmentTagId = generateId();
	await db.insert(knowledgeTags).values({
		id: compartmentTagId,
		name: `sub-compartment-${TAG}`,
		controlled: true,
		createdAt: nowIso(),
	});

	// The cleared user gets BOTH axes: clearance rank and the compartment tag. Granting
	// only one would make an "unauthorized" assertion pass for the wrong reason.
	for (const seed of [
		{
			principalType: "user" as const,
			principalId: clearedUserId,
			grantType: "clearance" as const,
			clearanceLevel: "confidential",
		},
		{
			principalType: "user" as const,
			principalId: clearedUserId,
			grantType: "tag" as const,
			tagId: compartmentTagId,
		},
	]) {
		for (const row of knowledgeGrantRows(seed)) {
			await db.insert(aclGrants).values(row as never);
		}
	}

	const col = await knowledgeService.createCollection({ name: `sub-inject-${TAG}` });
	collectionId = col.id;

	const secret = await knowledgeService.createEntry({
		collectionId,
		title: `Classified charging procedure ${TAG}`,
		content: "the confidential procedure body",
		keywords: [SECRET_KW],
	});
	secretEntryId = secret.id;
	await knowledgeService.updateEntryAcl(secretEntryId, {
		classificationLevel: "confidential",
		controlledTags: [compartmentTagId],
		// No owner: the owner short-circuit would bypass the dual-axis check being tested.
		ownerUserId: null,
	});

	const open = await knowledgeService.createEntry({
		collectionId,
		title: `Open runbook ${TAG}`,
		content: "the unclassified runbook body",
		keywords: [PUBLIC_KW],
	});
	publicEntryId = open.id;
});

afterAll(async () => {
	await closePrefixSnapshotStore();
});

/** Run one scan with a fresh cycle, so de-dup never hides a result under test. */
async function scan(opts: {
	text: string;
	turnUserId: string | null | undefined;
	source?: "buffered_message" | "team_message";
	parentId?: string;
}) {
	return scanSubagentTextForKnowledge({
		narratorId: subagentId,
		parentNarratorId: opts.parentId ?? parentNarratorId,
		text: opts.text,
		source: opts.source ?? "buffered_message",
		turnUserId: opts.turnUserId,
		projectId: null,
		cycle: { seq: Number.NaN, ids: new Set<string>() },
		locale: "en",
	});
}

describe("ACL: who may receive an injected entry", () => {
	test("an authorized acting user receives the classified entry", async () => {
		const result = await scan({
			text: `please look into ${SECRET_KW} on this machine`,
			turnUserId: clearedUserId,
		});
		expect(result).not.toBeNull();
		expect(result?.record.hits.map((h) => h.entryId)).toContain(secretEntryId);
		// The hint text is what actually reaches the model.
		expect(result?.content).toContain(secretEntryId);
	});

	test("an UNAUTHORIZED user does not receive it — not the title, not the excerpt", async () => {
		// The regression this guards: a subagent path that scanned without ACL, or that
		// resolved caps from the narrator instead of the user, would leak a confidential
		// entry to any session that happened to mention its keyword.
		const result = await scan({
			text: `please look into ${SECRET_KW} on this machine`,
			turnUserId: unclearedUserId,
		});
		expect(result).toBeNull();
	});

	test("the uncleared user still receives an UNCLASSIFIED entry (denial is targeted)", async () => {
		// Without this, the test above would also pass if injection were simply broken for
		// that user, which would prove nothing about the ACL.
		const result = await scan({
			text: `check the ${PUBLIC_KW} steps`,
			turnUserId: unclearedUserId,
		});
		expect(result?.record.hits.map((h) => h.entryId)).toContain(publicEntryId);
	});

	test("missing ONE axis is still a denial (clearance without the compartment)", async () => {
		const halfUserId = await makeUser("sub-half");
		for (const row of knowledgeGrantRows({
			principalType: "user",
			principalId: halfUserId,
			grantType: "clearance",
			clearanceLevel: "confidential",
		})) {
			await db.insert(aclGrants).values(row as never);
		}
		// Clearance is sufficient, the compartment tag is not held → denied.
		expect(await scan({ text: `about ${SECRET_KW}`, turnUserId: halfUserId })).toBeNull();
		// And the same user does get the unclassified entry, so the denial is about the axis.
		const open = await scan({ text: `about ${PUBLIC_KW}`, turnUserId: halfUserId });
		expect(open?.record.hits.map((h) => h.entryId)).toContain(publicEntryId);
	});
});

describe("ACL: no acting user means no injection", () => {
	test("an unresolvable acting user injects NOTHING, not the public baseline", async () => {
		// `resolveCapsByUserId(null)` is a legitimate anonymous read that returns public
		// entries, so passing null through would publish knowledge into a session nobody is
		// accountable for. The recovery/detached paths are exactly where this happens.
		const orphanParentId = await makeNarrator(); // no activeNarrators entry → no fallback
		expect(
			await scan({
				text: `check the ${PUBLIC_KW} steps`,
				turnUserId: null,
				parentId: orphanParentId,
			}),
		).toBeNull();
		expect(
			await scan({
				text: `check the ${PUBLIC_KW} steps`,
				turnUserId: undefined,
				parentId: orphanParentId,
			}),
		).toBeNull();
	});

	test("a STALE user id degrades to public-only and can never reach a classified entry", async () => {
		// Deliberately NOT the same rule as an absent id. "No userId at all" means nobody is
		// accountable, so nothing is injected (above). A userId that no longer resolves to a
		// row is a different situation — a deleted account, a stale detached run — and
		// `resolveCapsByUserId` answers it platform-wide with the anonymous baseline. The
		// primary loop's point A behaves identically, and diverging here would put a second,
		// conflicting answer to one question in the codebase.
		//
		// What has to hold is the security property, and it does: the anonymous baseline
		// carries rank 0 and no compartment tags, so a stale id cannot escalate. It sees
		// exactly what a logged-out reader may see.
		const classified = await scan({ text: `about ${SECRET_KW}`, turnUserId: "no-such-user" });
		expect(classified).toBeNull();

		const open = await scan({ text: `check the ${PUBLIC_KW} steps`, turnUserId: "no-such-user" });
		expect(open?.record.hits.map((h) => h.entryId)).toEqual([publicEntryId]);
	});
});

describe("acting-user resolution reuses the existing subagent decision", () => {
	test("the turn's own user wins over the parent session's", () => {
		activeNarrators.set(parentNarratorId, { _currentUserId: "parent-user" } as never);
		try {
			expect(resolveInjectionUserId("turn-user", parentNarratorId)).toBe("turn-user");
		} finally {
			activeNarrators.delete(parentNarratorId);
		}
	});

	test("only an omitted legacy user falls back; explicit null stays anonymous", () => {
		// This is the case that matters for a `Send` from the parent and for recovery
		// restarts: the message carries no `createdBy`, but the chain still has a human.
		activeNarrators.set(parentNarratorId, { _currentUserId: clearedUserId } as never);
		try {
			expect(resolveInjectionUserId(null, parentNarratorId)).toBeNull();
			expect(resolveInjectionUserId(undefined, parentNarratorId)).toBe(clearedUserId);
		} finally {
			activeNarrators.delete(parentNarratorId);
		}
	});

	test("neither present resolves to null, which callers must treat as no injection", () => {
		expect(resolveInjectionUserId(null, "not-an-active-narrator")).toBeNull();
	});
});

describe("agent-to-agent messages are scanned under the acting human's permissions", () => {
	test("a sibling's message resolves through the parent session's user, not the sender", async () => {
		// The decision: a team message carries no user of its own, so it resolves as the
		// chain's acting human. The sender being an agent grants nothing — and cannot,
		// because that human's own dual-axis caps still bound the result.
		activeNarrators.set(parentNarratorId, { _currentUserId: clearedUserId } as never);
		try {
			const result = await scan({
				text: `sibling reports a ${SECRET_KW} anomaly`,
				turnUserId: undefined,
				source: "team_message",
			});
			expect(result?.record.hits.map((h) => h.entryId)).toContain(secretEntryId);
		} finally {
			activeNarrators.delete(parentNarratorId);
		}
	});

	test("an explicitly anonymous run cannot inherit the parent's classified access", async () => {
		activeNarrators.set(parentNarratorId, { _currentUserId: clearedUserId } as never);
		try {
			expect(
				await scan({ text: `about ${SECRET_KW}`, turnUserId: null, source: "team_message" }),
			).toBeNull();
		} finally {
			activeNarrators.delete(parentNarratorId);
		}
	});

	test("a sibling's message CANNOT relay an entry the acting human may not read", async () => {
		// The escalation this forbids: an agent that itself learned about a classified entry
		// must not be able to surface it into a session whose human lacks clearance.
		activeNarrators.set(parentNarratorId, { _currentUserId: unclearedUserId } as never);
		try {
			const result = await scan({
				text: `sibling reports a ${SECRET_KW} anomaly`,
				turnUserId: undefined,
				source: "team_message",
			});
			expect(result).toBeNull();
		} finally {
			activeNarrators.delete(parentNarratorId);
		}
	});

	test("the heading distinguishes an incoming message from a tool-output hint", async () => {
		const result = await scan({
			text: `sibling mentions ${PUBLIC_KW}`,
			turnUserId: clearedUserId,
			source: "team_message",
		});
		expect(result?.content).toContain("incoming message");
		// Point B's wording must not be reused: the reader would be told a tool produced it.
		expect(result?.content).not.toContain("latest tool output");
	});
});

describe("compact-cycle de-dup", () => {
	test("personal scope survives the subagent body and durable ledger payload", async () => {
		const keyword = `subpersonal${TAG}`;
		const draft = await knowledgeBranchService.createStandalone(
			{ userId: clearedUserId, role: "user" },
			{ title: "Private", content: "secret personal content", keywords: [keyword] },
		);
		const result = await scanSubagentTextForKnowledge({
			narratorId: subagentId,
			parentNarratorId,
			text: keyword,
			source: "team_message",
			turnUserId: clearedUserId,
			cycle: { seq: -1, ids: new Set() },
			locale: "en",
		});
		expect(result?.record.hits).toContainEqual(
			expect.objectContaining({ scope: "personal", entryId: draft.id }),
		);
		expect(result?.body).toMatchObject({
			kind: "knowledge",
			hits: [{ scope: "personal", entryId: draft.id }],
		});
		expect(result?.content).toContain(JSON.stringify({ personalEntryId: draft.id }));
	});

	test("an entry already in the cycle set is not injected again", async () => {
		const cycle = { seq: -1, ids: new Set<string>() };
		const first = await scanSubagentTextForKnowledge({
			narratorId: subagentId,
			parentNarratorId,
			text: `first mention of ${PUBLIC_KW}`,
			source: "buffered_message",
			turnUserId: clearedUserId,
			projectId: null,
			cycle,
			locale: "en",
		});
		expect(first?.record.hits.map((h) => h.entryId)).toContain(publicEntryId);
		// The scan records its own hits, so a second message in the same cycle is quiet.
		expect(cycle.ids.has(`global:${publicEntryId}`)).toBe(true);

		const second = await scanSubagentTextForKnowledge({
			narratorId: subagentId,
			parentNarratorId,
			text: `second mention of ${PUBLIC_KW}`,
			source: "buffered_message",
			turnUserId: clearedUserId,
			projectId: null,
			cycle,
			locale: "en",
		});
		expect(second).toBeNull();
	});

	test("the cycle is keyed by narrator, so a continuation reuses the same set", () => {
		// A per-invocation set is the bug this prevents: `resumeSubagent` re-enters
		// `executeSubagent`, and a fresh set there would re-inject everything.
		const a = getSubagentKnowledgeCycle(subagentId);
		a.ids.add("sentinel-entry");
		expect(getSubagentKnowledgeCycle(subagentId).ids.has("sentinel-entry")).toBe(true);
		expect(getSubagentKnowledgeCycle(parentNarratorId).ids.has("sentinel-entry")).toBe(false);
	});
});

describe("nothing to say produces no row", () => {
	test("empty text and keyword-free text both return null", async () => {
		expect(await scan({ text: "   ", turnUserId: clearedUserId })).toBeNull();
		expect(
			await scan({ text: "a message mentioning nothing indexed", turnUserId: clearedUserId }),
		).toBeNull();
	});
});

describe("buffered knowledge hint reaches the resumed executor input", () => {
	let deliverySeq = 0;
	async function resumeBufferedMessage(
		officialApi: boolean,
		keyword: string,
		authorized: boolean,
		drainInExecutor = false,
	) {
		const prefix = "buffered_knowledge";
		const model = `${prefix}:claude-sonnet-4`;
		settings.anthropicProviders = [
			{
				id: generateId(),
				name: "Buffered knowledge regression",
				prefix,
				apiKey: "test-only",
				baseUrl: "https://example.invalid/v1",
				defaultModel: "claude-sonnet-4",
				officialApi,
			},
		];
		const narratorId = generateId();
		const toolUseId = generateId();
		const toolCallId = generateId();
		const messageId = generateId();
		// An old Agent call remains provenance only; a resumed child must not rewrite it.
		await db.insert(narratorMessages).values({
			id: messageId,
			narratorId: parentNarratorId,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: "Agent", input: {} }],
			createdAt: nowIso(),
		});
		await db.insert(narratorMessageRefs).values({
			id: generateId(),
			narratorId: parentNarratorId,
			messageId,
			seq: ++deliverySeq,
		});
		await insertToolCalls(db, {
			id: toolCallId,
			narratorId: parentNarratorId,
			messageId,
			toolUseId,
			toolName: "Agent",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			status: "success",
			outputJson: "Previous run result",
			createdAt: nowIso(),
		});
		await db.insert(narrators).values({
			id: narratorId,
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId,
			traits: ["standalone"],
			status: "idle",
			model,
			cwd: process.env.HOME,
			autoContinuationOverride: "off",
			// Legacy input: preserve the old transcript mount, never reactivate result delivery.
			runtimeRegistrationJson: {
				version: 1,
				run: {
					logicalRunId: `knowledge-${narratorId}`,
					deliverTo: { narratorId: parentNarratorId, toolUseId, toolCallId },
				},
			},
			createdAt: nowIso(),
			updatedAt: nowIso(),
		});
		const originBefore = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.id, toolCallId),
		});
		const text = `BUFFERED_REQUEST_MARKER inspect ${keyword}`;
		const userId = authorized ? clearedUserId : unclearedUserId;
		const creator = await db.query.users.findFirst({ where: eq(users.id, userId) });
		const modelText = projectSenderText(text, {
			kind: "human",
			id: userId,
			name: creator?.username,
		});
		await enqueueBufferedMessage(narratorId, text, undefined, null, userId);
		// What the model is sent: the host-built history (not the rows it was built from).
		const requests: Array<{
			userText: string;
			history: unknown;
			narratorId: string;
			userId: string | null | undefined;
			model: string;
		}> = [];
		const executor = spyOn(narratorExecutor, "executeAgentLoop").mockImplementation(
			async (input) => {
				requests.push({
					userText: input.userText,
					history: structuredClone(sentHistory(input.history)),
					narratorId: input.config.narratorId,
					userId: input.config.userId,
					model: input.config.model,
				});
				return { finalText: "done", hasError: false, shouldUpdateTitle: false };
			},
		);
		try {
			expect(process.env.NARRAFORK_TEST).toBe("1");
			// The one input consumer scans with real ACL, persists a sys row, and rebuilds
			// real provider history — whether the queued input wakes an idle session or is
			// adopted at the end of a running pass.
			if (drainInExecutor) {
				const handle = await startNarratorRun({
					narratorId,
					locale: "en",
					text: "initial dispatch",
					principal: null,
				});
				expect(handle.started).toBe(true);
				await handle.terminal;
			} else {
				expect((await resumeBufferedMessagesIfIdle(narratorId, "en")).resumed).toBe(true);
			}
			const deadline = Date.now() + 5_000;
			while (requests.length < (drainInExecutor ? 2 : 1) || getExecutionOwner(narratorId)) {
				if (Date.now() > deadline) throw new Error("Timed out waiting for the queued input run");
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(requests).toHaveLength(drainInExecutor ? 2 : 1);
			expect(requests.every((request) => request.narratorId === narratorId)).toBe(true);
			const request = requests[requests.length - 1];
			expect(request).toMatchObject({ narratorId, userId, model });
			expect(
				await db.query.narratorToolCalls.findFirst({ where: eq(narratorToolCalls.id, toolCallId) }),
			).toEqual(originBefore);
			const child = await narratorService.getById(narratorId);
			expect(child.runtimeRegistrationJson?.historyPlacement).toEqual({ toolUseId });
			expect(child.runtimeRegistrationJson?.run?.principal).toEqual({ userId });
			expect(child.runtimeRegistrationJson?.run).not.toHaveProperty("deliverTo");
			// The queued message and its hint are persisted rows: the history carries both.
			expect(request.userText).toBe("");
			const historyText = historyStrings(request.history);
			const rows = await narratorService.getModelHistorySinceLastCompact(narratorId);
			expect(rows.find((row) => row.role === "user")).toMatchObject({
				contentText: text,
				createdBy: userId,
				parentToolUseId: null,
			});
			// Prefix context updates are also sys rows; identify the knowledge hint by its block.
			const hints = rows.filter(
				(row) =>
					row.role === "sys" &&
					(row.contentJson as Array<{ type: string }> | null)?.some(
						(block) => block.type === "knowledge_hint",
					),
			);
			expect(hints).toHaveLength(authorized ? 1 : 0);
			const hint = hints[0];
			if (authorized) {
				expect(hint?.contentText).toContain(secretEntryId);
				expect(hint?.parentToolUseId).toBeNull();
				expect(hint?.contentText).not.toContain("<sender");
				expect(historyText).toContain(modelText);
				expect(historyText).toContain(hint?.contentText ?? "");
				expect(JSON.stringify(request).match(/BUFFERED_REQUEST_MARKER/g)).toHaveLength(1);
				// Official endpoints take the hint as a system message; compatible ones as input.
				const hintMessage = (request.history as Array<{ role: string }>).find((message) =>
					JSON.stringify(message).includes(secretEntryId),
				);
				expect(hintMessage?.role).toBe(officialApi ? "system" : "user");
				expect(JSON.stringify(request).match(/Relevant knowledge-base entries/g)).toHaveLength(1);
			} else {
				// A denied/no-hit scan must not invent input or replay old input.
				expect(hint).toBeUndefined();
				expect(historyText).toContain(modelText);
				expect(JSON.stringify(request).match(/BUFFERED_REQUEST_MARKER/g)).toHaveLength(1);
				expect(JSON.stringify(request)).not.toContain(secretEntryId);
				expect(JSON.stringify(request)).not.toContain(`Classified charging procedure ${TAG}`);
				expect(JSON.stringify(request)).not.toContain("the confidential procedure body");
			}
		} finally {
			executor.mockRestore();
			await clearBufferedMessages(narratorId);
		}
	}

	test("compatible Anthropic carries the new sys hint and buffered message as the latest input", () =>
		resumeBufferedMessage(false, SECRET_KW, true));

	test("the executor's own pass-restart drain also carries the extracted hint", () =>
		resumeBufferedMessage(false, SECRET_KW, true, true));

	test("official Anthropic keeps the hint as system history without injecting it twice", () =>
		resumeBufferedMessage(true, SECRET_KW, true));

	test("ACL denial leaves only the buffered user's message", () =>
		resumeBufferedMessage(false, SECRET_KW, false));

	test("a keyword-free message is preserved without a synthetic hint", () =>
		resumeBufferedMessage(false, "no-matching-entry", false));
});
