import { afterEach, beforeEach, expect, test } from "bun:test";
import { db, sqlite } from "@server/db";
import { apiRequests, narratorMessages, narrators } from "@server/db/schema";
import {
	DIAGNOSTICS_MAX_BYTES,
	finishApiRequest,
	startApiRequest,
} from "@server/lib/api-request-tracker";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../tests/setup";
import { listModelRoutingHistory } from "./model-routing-history";
import { resetActiveUpstreamSession } from "./narrator-session-state";
import { UsageHistoryService } from "./usage-history-service";

// Real isolated file-backed database: history must be readable by a different DB connection.
const narratorId = "route-history";
const createdAt = "2026-10-10T01:00:00.000Z";
const startedAt = "2026-10-10T00:59:58.000Z";
const model = "gateway:channel:example";
const provider = "gateway";
const selection = "auto:example";
const route = { startedAt, selection, routeReason: "price" as const };

beforeEach(() => {
	cleanDb(sqlite);
	db.insert(narrators)
		.values([narratorId, "sibling"].map((id) => ({ id, createdAt, updatedAt: createdAt })))
		.run();
	db.insert(narratorMessages)
		.values({
			id: "answer",
			narratorId,
			role: "assistant",
			createdAt,
			contentJson: [{ type: "text", text: "private answer" }],
		})
		.run();
});
afterEach(() => cleanDb(sqlite));

test("a recorded dispatch survives session reset, not narrator deletion; route-only metadata is not an error", async () => {
	const modelRoute = { ...route, credentialId: "private credential", prompt: "private prompt" };
	const handle = startApiRequest({ kind: "narrator", provider, model, narratorId, modelRoute });
	modelRoute.selection = "auto:later";
	await finishApiRequest(handle, { messageId: "answer" });
	const row = db.select().from(apiRequests).where(eq(apiRequests.id, handle.id)).get();
	if (!row) throw new Error("Expected a persisted request row");
	expect(JSON.parse(row.diagnosticsJson ?? "{}").modelRoute).toEqual(route);
	resetActiveUpstreamSession(narratorId);
	expect(await listModelRoutingHistory(narratorId)).toEqual({
		items: [
			{ provider, concreteValue: model, ...route, recordedAt: row.createdAt, outcome: "reply" },
		],
		nextCursor: null,
	});
	const usage = new UsageHistoryService(db);
	expect(await usage.getUsageRecord(handle.id)).toMatchObject({
		hasDiagnostics: false,
		diagnostics: null,
	});
	expect((await usage.listUsageHistoryCursor({ narratorId })).records[0]?.hasDiagnostics).toBe(
		false,
	);
	// A deleted message unlinks the evidence, then the narrator's own rows cascade.
	db.delete(narratorMessages).where(eq(narratorMessages.id, "answer")).run();
	expect((await listModelRoutingHistory(narratorId)).items[0]?.outcome).toBe("completed");
	db.delete(narrators).where(eq(narrators.id, narratorId)).run();
	expect((await listModelRoutingHistory(narratorId)).items).toEqual([]);
});

test("failed attempts retain bounded diagnostics but never surface them as a reply or as routing data", async () => {
	const handle = startApiRequest({
		kind: "narrator",
		provider,
		model,
		narratorId,
		modelRoute: route,
		credentialId: "private credential",
	});
	await finishApiRequest(handle, {
		messageId: "answer",
		errorMessage: "sensitive response",
		diagnostics: {
			schema: "narrafork.error-diagnostics.v1",
			statusCode: 503,
			recordingRequestId: "attempt",
			responseSnippet: "private response".repeat(1_000),
			message: "错误".repeat(8_192),
		},
	});
	const row = db.select().from(apiRequests).where(eq(apiRequests.id, handle.id)).get();
	if (!row) throw new Error("Expected a persisted request row");
	expect(Buffer.byteLength(row.diagnosticsJson ?? "")).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
	const usage = new UsageHistoryService(db);
	const record = await usage.getUsageRecord(handle.id);
	expect(record?.hasDiagnostics).toBe(true);
	expect(record?.diagnostics).toMatchObject({ recordingRequestId: "attempt" });
	expect(record?.diagnostics).not.toHaveProperty("modelRoute");
	expect((await listModelRoutingHistory(narratorId)).items).toEqual([
		{ provider, concreteValue: model, ...route, recordedAt: row.createdAt, outcome: "failed" },
	]);
});

test("accounting time bounds and ties page only the current narrator; old or invalid records don't acquire reasons", async () => {
	const base = { narratorId, createdAt, provider, model: "legacy" };
	db.insert(apiRequests)
		.values([
			{ ...base, id: "1", diagnosticsJson: "malformed" },
			{
				...base,
				id: "2",
				model: "b",
				diagnosticsJson: JSON.stringify({ reason: "sticky", message: "private" }),
			},
			{
				...base,
				id: "3",
				model: "c",
				diagnosticsJson: JSON.stringify({ modelRoute: { ...route, routeReason: "untrusted" } }),
			},
			{ ...base, id: "4", model: "other", narratorId: "sibling" },
			{ ...base, id: "5", model: "aux", kind: "reflection" },
			{ ...base, id: "6", model: "before", createdAt: startedAt },
			{ ...base, id: "7", model: "boundary", createdAt: "2026-10-11T01:00:00.000Z" },
		])
		.run();
	const options = { from: "2026-10-10T03:00:00+02:00", to: "2026-10-11T01:00:00Z", limit: 2 };
	const page = await listModelRoutingHistory(narratorId, options);
	expect(page.items.map((item) => item.concreteValue)).toEqual(["gateway:c", "gateway:b"]);
	expect(page.nextCursor).toBeString();
	const next = await listModelRoutingHistory(narratorId, { ...options, cursor: page.nextCursor! });
	expect(next.nextCursor).toBeNull();
	expect(next.items).toEqual([
		{ recordedAt: createdAt, provider, concreteValue: "gateway:legacy", outcome: "completed" },
	]);
	for (const item of [...page.items, ...next.items]) expect(item.routeReason).toBeUndefined();
});

test("rejects invalid cursors, inverted timestamps, or cancellation and caps page size", async () => {
	for (const options of [
		{ cursor: "invalid" },
		{ from: "yesterday" },
		{ from: createdAt, to: startedAt },
		{ limit: 0 },
	]) {
		await expect(listModelRoutingHistory(narratorId, options)).rejects.toThrow();
	}
	await expect(
		listModelRoutingHistory(narratorId, { signal: AbortSignal.abort() }),
	).rejects.toThrow();
	db.insert(apiRequests)
		.values(Array.from({ length: 52 }, (_, i) => ({ id: `row-${i}`, narratorId, createdAt })))
		.run();
	expect((await listModelRoutingHistory(narratorId)).items).toHaveLength(20);
	expect((await listModelRoutingHistory(narratorId, { limit: 999 })).items).toHaveLength(50);
});
