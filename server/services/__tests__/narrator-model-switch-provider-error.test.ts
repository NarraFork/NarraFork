/**
 * A failure that says the provider itself is unusable (deleted, disabled, no default model)
 * is about the model the session ran on. Picking another model must take it off the session:
 * otherwise the page shows the new model next to an error that names the old provider.
 */

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessageRefs, narratorMessages, narrators } from "../../db/schema";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const wsBroadcasts: Array<Record<string, unknown>> = [];
const realNarratorWs = { ...(await import("../../websocket/narrator-ws")) };
mock.module("../../websocket/narrator-ws", () => ({
	...realNarratorWs,
	broadcastToNarrator: (_narratorId: string, message: Record<string, unknown>) => {
		wsBroadcasts.push(message);
	},
}));

const { narratorService } = await import("../narrator-service");
const { resolveProviderAndModel } = await import("../../lib/agent/provider");

const NOW = "2026-12-28T00:00:00.000Z";
const OLD = "deleted-provider:m1";
const NEW = "new-provider:m1";
const UPSTREAM_ERROR = "404 The requested model is not available in your region.";
let id = "";
let serial = 0;

/** The text a session really stores: whatever the resolver throws for a deleted provider. */
function missingProviderError(): string {
	try {
		resolveProviderAndModel(OLD);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected the deleted provider not to resolve");
}

/** Fail the session's turn the way the agent loop does: status, message and error card. */
async function failTurn(errorMessage: string): Promise<void> {
	await narratorService.updateStatus(id, "idle", { substatus: ["error"], errorMessage });
}

function row() {
	const found = db.select().from(narrators).where(eq(narrators.id, id)).get();
	if (!found) throw new Error("narrator missing");
	return { ...found, substatus: JSON.parse(found.substatus) as string[] };
}

function cards() {
	return db
		.select({ id: narratorMessages.id, text: narratorMessages.contentText })
		.from(narratorMessageRefs)
		.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
		.where(eq(narratorMessageRefs.narratorId, id))
		.all()
		.filter((message) => message.text?.startsWith("[Error]"));
}

beforeEach(() => {
	cleanDb(sqlite);
	id = `model-switch-error-${++serial}`;
	db.insert(narrators)
		.values({
			id,
			status: "working",
			substatus: "[]",
			visibility: "public",
			model: OLD,
			createdAt: NOW,
			updatedAt: NOW,
		})
		.run();
	wsBroadcasts.length = 0;
});

afterAll(() => fixture.close());

describe("switching the model of a session whose provider was unusable", () => {
	test("takes the error off the session, card included, and tells open pages", async () => {
		await failTurn(missingProviderError());
		expect(row()).toMatchObject({ status: "idle", errorMessage: missingProviderError() });
		const [card] = cards();
		if (!card) throw new Error("expected an error card");
		wsBroadcasts.length = 0;

		await narratorService.updateModel(id, NEW, { pickedBy: "user" });

		expect(row()).toMatchObject({ model: NEW, status: "idle", errorMessage: null });
		expect(row().substatus).not.toContain("error");
		expect(cards()).toEqual([]);
		expect(wsBroadcasts).toContainEqual({
			type: "messages_deleted",
			narratorId: id,
			deletedMessageIds: [card.id],
		});
		const status = wsBroadcasts.find((message) => message.type === "substatus_change");
		expect(status).toMatchObject({ status: "idle", errorMessage: null, errorRetryable: null });
		expect(status?.substatus).not.toContain("error");
	});

	test("still finds the card once the context was cleared after the failure", async () => {
		await failTurn(missingProviderError());
		await narratorService.clearContext(id);
		await narratorService.updateModel(id, NEW);
		expect(row().errorMessage).toBeNull();
		expect(cards()).toEqual([]);
	});

	test("covers a plugin provider and a missing default model", async () => {
		for (const message of [
			"Provider my-plugin is unavailable: runtime-crash",
			JSON.stringify({
				type: "catalog_error",
				error: "No default model is configured. Choose one in Settings → Models, then retry.",
				messageCode: "DEFAULT_MODEL_NOT_CONFIGURED",
				messageParams: {},
			}),
		]) {
			db.update(narrators).set({ model: OLD, status: "working" }).run();
			await failTurn(message);
			await narratorService.updateModel(id, NEW);
			expect(row().errorMessage).toBeNull();
			expect(cards()).toEqual([]);
		}
	});

	test("keeps other substatus tags and the earlier errors in the history", async () => {
		await failTurn(UPSTREAM_ERROR);
		db.update(narrators).set({ status: "working" }).run();
		await failTurn(missingProviderError());
		await narratorService.updateSubstatus(id, [...row().substatus, "compacting"]);
		await narratorService.updateModel(id, NEW);
		expect(row().substatus).toContain("compacting");
		expect(cards().map((card) => card.text)).toEqual([`[Error] ${UPSTREAM_ERROR}`]);
	});
});

describe("the error stays", () => {
	test("when it came from the upstream service", async () => {
		for (const message of [UPSTREAM_ERROR, "Tool Browser is disabled", "429 Too Many Requests"]) {
			db.update(narrators).set({ model: OLD, status: "working" }).run();
			await failTurn(message);
			await narratorService.updateModel(id, NEW);
			expect(row()).toMatchObject({ model: NEW, errorMessage: message });
			expect(row().substatus).toContain("error");
		}
		expect(cards()).toHaveLength(3);
	});

	test("when the same model is saved again", async () => {
		await failTurn(missingProviderError());
		await narratorService.updateModel(id, OLD);
		expect(row().errorMessage).toBe(missingProviderError());
		expect(cards()).toHaveLength(1);
	});

	test("and a running session is left alone", async () => {
		db.update(narrators)
			.set({ status: "working", substatus: '["reasoning"]', errorMessage: missingProviderError() })
			.run();
		await narratorService.updateModel(id, NEW);
		expect(row()).toMatchObject({
			model: NEW,
			status: "working",
			substatus: ["reasoning"],
			errorMessage: missingProviderError(),
		});
	});
});
