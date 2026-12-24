/**
 * settled-tool-broadcast.test.ts — a run cut short must tell open pages what it changed.
 *
 * These writes end tool calls without a `tool_result` event. A mounted page learns a
 * tool's status only from its own frame, so a silent write left the card "running"
 * until the page was reloaded.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { cleanDb } from "../../../tests/setup";
import { insertToolCalls } from "../../../tests/tool-output";
import { narratorMessageRefs, narratorMessages, narrators } from "../../db/schema";
import { eventBus } from "../../lib/event-bus";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

// The re-sent message reads its position through a read worker, so use a real file.
const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { completeOrphanedToolCalls, finalizeInterruptedRun, finalizeOrCleanupPartialMessage } =
	await import("../narrator-session");

const now = "2026-12-24T10:00:00.000Z";
let frames: Array<Record<string, unknown>> = [];
const onFrame = (event: { narratorId: string; message: { type: string } }) => {
	if (event.narratorId === "n1") frames.push(event.message);
};
eventBus.on("narrator:message_broadcast", onFrame);

type SeedStatus = "initializing" | "running" | "success";
async function seed(content: unknown[], calls: Array<[id: string, status: SeedStatus]>) {
	await db.insert(narrators).values({ id: "n1", createdAt: now, updatedAt: now });
	await db.insert(narratorMessages).values({
		id: "m1",
		narratorId: "n1",
		role: "assistant",
		contentJson: content,
		createdAt: now,
	});
	await db
		.insert(narratorMessageRefs)
		.values({ id: "ref-m1", narratorId: "n1", messageId: "m1", seq: 0 });
	for (const [id, status] of calls)
		insertToolCalls(db, {
			id: `ledger-${id}`,
			narratorId: "n1",
			messageId: "m1",
			toolUseId: id,
			toolName: "Bash",
			status,
			inputJson: { command: id },
			outputJson: status === "success" ? "ok" : null,
			createdAt: now,
		});
}
const toolUse = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: id } });
const ofType = (type: string) => frames.filter((frame) => frame.type === type);

beforeEach(() => {
	cleanDb(sqlite);
	frames = [];
});
afterEach(() => cleanDb(sqlite));
afterAll(async () => {
	eventBus.off("narrator:message_broadcast", onFrame);
	mock.module("../../db", () => realDb);
	await fixture.close();
});

describe("a run cut short", () => {
	test("stopping during tool execution ends exactly the running cards on open pages", async () => {
		await seed(
			[toolUse("done"), toolUse("busy")],
			[
				["done", "success"],
				["busy", "running"],
			],
		);
		// No partial message: the response had finished and its tools were executing.
		await finalizeInterruptedRun(
			{ events: new EventEmitter(), locale: "en" } as unknown as Parameters<
				typeof finalizeInterruptedRun
			>[0],
			"n1",
		);
		expect(ofType("tool_completed")).toEqual([
			expect.objectContaining({
				toolCallId: "ledger-busy",
				toolUseId: "busy",
				status: "fail",
				output: expect.any(String),
			}),
		]);
	});

	test("plan approval completes the leftover cards on open pages", async () => {
		await seed([toolUse("plan")], [["plan", "running"]]);
		await completeOrphanedToolCalls("n1");
		expect(ofType("tool_completed")).toEqual([
			expect.objectContaining({ toolCallId: "ledger-plan", status: "success" }),
		]);
	});

	test("a kept partial message is sent again without its unexecuted tool call", async () => {
		await seed(
			[{ type: "text", text: "kept" }, toolUse("done"), toolUse("never")],
			[
				["done", "success"],
				["never", "initializing"],
			],
		);
		expect(await finalizeOrCleanupPartialMessage("m1", "n1")).toBe(true);
		const sent = ofType("message");
		expect(sent).toHaveLength(1);
		expect(sent[0].message).toMatchObject({ id: "m1" });
		const body = JSON.stringify(sent[0].message);
		expect(body).toContain("done");
		expect(body).not.toContain("never");
	});

	test("a removed partial message disappears from open pages", async () => {
		await seed([toolUse("never")], [["never", "initializing"]]);
		expect(await finalizeOrCleanupPartialMessage("m1", "n1")).toBe(false);
		expect(ofType("messages_deleted")).toEqual([
			expect.objectContaining({ deletedMessageIds: ["m1"] }),
		]);
	});
});
