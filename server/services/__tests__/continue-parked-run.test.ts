/** Continue addresses only this session; a historical Agent card owns no parked execution. */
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
	owner?.release();
	owner = null;
	cleanDb(sqlite);
});

afterAll(async () => {
	await fixture.close();
	mock.module("../../db", () => realDb);
});

describe("independent session continuation", () => {
	test("a live owner refuses Continue rather than queueing a wake or starting a second run", async () => {
		owner = ownership.tryClaimExecution(ID, "run");
		if (!owner) throw new Error("fixture could not claim execution");
		const response = await app().request(`/narrators/${ID}/continue`, { method: "POST" });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: "Cannot continue while narrator is already running",
		});
		expect(ownership.getExecutionOwner(ID)).toBe(owner);
		expect(await getBufferedMessagesAsync(ID)).toEqual([]);
	});

	test("the retired recovery action cannot restart helpers or enqueue a synthetic Watch turn", async () => {
		owner = ownership.tryClaimExecution(ID, "run");
		if (!owner) throw new Error("fixture could not claim execution");
		const response = await app().request(`/narrators/${ID}/subagent-recovery`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messageId: "card", subagentIds: ["helper"], mode: "watch" }),
		});
		expect(response.status).toBe(404);
		expect(ownership.getExecutionOwner(ID)).toBe(owner);
		expect(ownership.getExecutionOwner("helper")).toBeUndefined();
		expect(await getBufferedMessagesAsync(ID)).toEqual([]);
	});
});
