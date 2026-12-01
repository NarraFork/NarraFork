/**
 * Continue on a run parked between turns.
 *
 * A parked run (held by the user, or a delivering run waiting for the work it started)
 * keeps its execution owner while executing nothing: the status is idle and the route's
 * running-guard admits the click. The regression pinned here: Continue then fell into the
 * subagent-recovery stage, which saw the kept owner and rejected the click with "Cannot
 * recover subagents while the narrator is already running". The owner that must continue
 * is the parked run itself, so Continue is delivered to it as input and wakes it.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import { narratorMessageRefs, narratorMessages, narrators, users } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite, activeDatabaseBackend: "sqlite" }));
const realRecovery = { ...(await import("../narrator-subagent-recovery")) };
const recoveryCalls: string[] = [];
mock.module("../narrator-subagent-recovery", () => ({
	...realRecovery,
	resumeRecoverySubagents: async () => {
		recoveryCalls.push("resume");
		return { resumed: ["helper"], skipped: [] };
	},
	markRecoveryCardResolved: async () => {
		recoveryCalls.push("resolve");
	},
	startRecoveryWatchBatch: async () => {
		recoveryCalls.push("watch");
		throw new Error("a parked run must not get a synthetic Watch turn");
	},
}));
const { narratorRoutes } = await import("../../routes/narrators");
const ownership = await import("../agent-runtime/ownership");
const { getBufferedMessagesAsync } = await import("../narrator-buffer");

const ID = "parked";
const now = new Date().toISOString();

function app() {
	const hono = new Hono();
	hono.use("*", async (c, next) => {
		c.set("user", { sub: "owner", role: "user", iat: 0, exp: 2_147_483_647 });
		await next();
	});
	hono.onError(
		(error) =>
			new Response(JSON.stringify({ error: error.message }), {
				status: error instanceof AppError ? error.statusCode : 500,
				headers: { "Content-Type": "application/json" },
			}),
	);
	hono.route("/narrators", narratorRoutes);
	return hono;
}

let owner: ReturnType<typeof ownership.tryClaimExecution> = null;

beforeEach(async () => {
	cleanDb(sqlite);
	await db
		.insert(users)
		.values({ id: "owner", username: "owner", passwordHash: "x", role: "user", createdAt: now });
	await db.insert(narrators).values({
		id: ID,
		status: "idle",
		traits: ["standalone"],
		ownerUserId: "owner",
		visibility: "private",
		writeAudience: "owner",
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(narratorMessages).values({
		id: "answer",
		narratorId: ID,
		role: "assistant",
		messageUuid: "answer-uuid",
		contentJson: [{ type: "text", text: "partial answer" }],
		createdAt: now,
	});
	await db
		.insert(narratorMessageRefs)
		.values({ id: "answer-ref", narratorId: ID, messageId: "answer", seq: 1 });
});

afterEach(() => {
	recoveryCalls.length = 0;
	owner?.release();
	owner = null;
	cleanDb(sqlite);
});

afterAll(async () => {
	await fixture.close();
	mock.module("../narrator-subagent-recovery", () => realRecovery);
	mock.module("../../db", () => realDb);
});

describe("POST /narrators/:id/continue on a parked run", () => {
	test("delivers Continue to the parked run and wakes it instead of rejecting", async () => {
		owner = ownership.tryClaimExecution(ID, "run");
		if (!owner) throw new Error("fixture could not claim execution");
		const wakes: string[] = [];
		ownership.setRunControl(owner, {
			wake: (reason: string) => wakes.push(reason),
		} as unknown as Parameters<typeof ownership.setRunControl>[1]);
		ownership.setExecutionSuspended(owner, true);

		const response = await app().request(`/narrators/${ID}/continue`, { method: "POST" });
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body).toMatchObject({ ok: true, buffered: true });
		// The parked owner is untouched: the same run continues, no second loop started.
		expect(ownership.getExecutionOwner(ID)).toBe(owner);
		const queued = await getBufferedMessagesAsync(ID);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.text.length).toBeGreaterThan(0);
		for (let i = 0; i < 50 && wakes.length === 0; i++) await Bun.sleep(10);
		expect(wakes).toEqual(["input"]);
	});
});

describe("POST /narrators/:id/subagent-recovery on a parked run", () => {
	test("restarts the agents and tells the parked run as queued input, even in watch mode", async () => {
		owner = ownership.tryClaimExecution(ID, "run");
		if (!owner) throw new Error("fixture could not claim execution");
		const wakes: string[] = [];
		ownership.setRunControl(owner, {
			wake: (reason: string) => wakes.push(reason),
		} as unknown as Parameters<typeof ownership.setRunControl>[1]);
		ownership.setExecutionSuspended(owner, true);

		const response = await app().request(`/narrators/${ID}/subagent-recovery`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messageId: "card", subagentIds: ["helper"], mode: "watch" }),
		});
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body).toMatchObject({ ok: true, mode: "notify", resumed: 1 });
		expect(recoveryCalls).toEqual(["resume", "resolve"]);
		expect(ownership.getExecutionOwner(ID)).toBe(owner);
		const queued = await getBufferedMessagesAsync(ID);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.text).toContain("helper");
		for (let i = 0; i < 50 && wakes.length === 0; i++) await Bun.sleep(10);
		expect(wakes).toEqual(["input"]);
	});
});
