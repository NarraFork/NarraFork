import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sqlite } from "../../db";
import { generateId } from "../../lib/id";
import { narratorService } from "../narrator-service";

const NARRATOR_ID = "history-recovery-n";
const createdIds: string[] = [];

beforeEach(() => {
	const now = new Date().toISOString();
	sqlite
		.query(
			`INSERT INTO narrators (id, type, variant, created_at, updated_at) VALUES (?, 'primary', 'primary', ?, ?)`,
		)
		.run(NARRATOR_ID, now, now);
	createdIds.push(NARRATOR_ID);
});

afterEach(() => {
	for (const id of createdIds.splice(0)) {
		sqlite.query(`DELETE FROM narrator_tool_calls WHERE narrator_id = ?`).run(id);
		sqlite.query(`DELETE FROM narrator_message_refs WHERE narrator_id = ?`).run(id);
		sqlite.query(`DELETE FROM narrator_messages WHERE narrator_id = ?`).run(id);
		sqlite.query(`DELETE FROM narrators WHERE id = ?`).run(id);
	}
});

function insertMessage(opts: {
	seq: number;
	role: string;
	contentJson: string;
	contentText?: string;
	toolCount?: number;
}) {
	const messageId = generateId();
	const now = new Date().toISOString();
	sqlite
		.query(
			`INSERT INTO narrator_messages (id, narrator_id, role, content_json, content_text, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(messageId, NARRATOR_ID, opts.role, opts.contentJson, opts.contentText ?? null, now);
	sqlite
		.query(
			`INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, ?, ?, ?)`,
		)
		.run(generateId(), NARRATOR_ID, messageId, opts.seq);
	for (let i = 0; i < (opts.toolCount ?? 0); i++) {
		sqlite
			.query(
				`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, is_file_history_checkpoint, created_at)
				 VALUES (?, ?, ?, ?, 'Bash', 'success', 0, ?)`,
			)
			.run(generateId(), NARRATOR_ID, messageId, `tu-${opts.seq}-${i}`, now);
	}
	return messageId;
}

describe("history-recovery scan", () => {
	test("lists oversized messages without reading content bodies", async () => {
		const normal = insertMessage({
			seq: 1,
			role: "user",
			contentJson: JSON.stringify([{ type: "text", text: "hello" }]),
			contentText: "hello",
			toolCount: 1,
		});
		const oversized = insertMessage({
			seq: 2,
			role: "assistant",
			contentJson: JSON.stringify([{ type: "text", text: "x".repeat(64) }]),
			contentText: "x".repeat(64),
			toolCount: 40,
		});
		const result = await narratorService.getHistoryRecovery(NARRATOR_ID);
		expect(result.candidates.map((c) => c.messageId)).toEqual([oversized]);
		expect(result.candidates[0]?.toolCount).toBe(40);
		expect(result.candidates[0]?.latest).toBe(true);
		expect(result.candidates.some((c) => c.messageId === normal)).toBe(false);
		expect(result.thresholds.toolCount).toBe(32);
	});

	test("flags a single huge content_json even with few tool calls", async () => {
		const huge = insertMessage({
			seq: 3,
			role: "assistant",
			contentJson: "[]",
			contentText: "x",
			toolCount: 0,
		});
		sqlite
			.query(`UPDATE narrator_messages SET content_json = ? WHERE id = ?`)
			.run(JSON.stringify([{ type: "text", text: "y".repeat(1_500_000) }]), huge);
		const result = await narratorService.getHistoryRecovery(NARRATOR_ID);
		expect(result.candidates.map((c) => c.messageId)).toEqual([huge]);
		expect(result.candidates[0]?.byteSize).toBeGreaterThan(1024 * 1024);
	});

	test("marks only the highest-seq candidate as latest", async () => {
		const first = insertMessage({ seq: 1, role: "assistant", contentJson: "[]", toolCount: 35 });
		const second = insertMessage({ seq: 2, role: "assistant", contentJson: "[]", toolCount: 50 });
		const result = await narratorService.getHistoryRecovery(NARRATOR_ID);
		expect(result.candidates.map((c) => c.messageId)).toEqual([second, first]);
		expect(result.candidates[0]?.latest).toBe(true);
		expect(result.candidates[1]?.latest).toBe(false);
	});

	test("an oversized tail keeps its real identity and the older timeline accessible without deletion", async () => {
		insertMessage({
			seq: 1,
			role: "user",
			contentJson: JSON.stringify([{ type: "text", text: "hi" }]),
		});
		// 501 tool_call rows is what trips assertAggregateBudget (500 metadata limit):
		// collectToolUseIds walks msg.toolCalls (the relation), not content_json alone.
		const oversized = insertMessage({
			seq: 2,
			role: "assistant",
			contentJson: JSON.stringify([{ type: "text", text: "boom" }]),
			toolCount: 501,
		});
		const tail = await narratorService.getPretextDocumentPage(NARRATOR_ID, { limit: 10 });
		expect(tail).toMatchObject({ minSeq: 2, maxSeq: 2, hasNext: false, hasPrev: true });
		expect(tail.messages).toHaveLength(1);
		expect(tail.messages[0]).toMatchObject({
			id: oversized,
			seq: 2,
			role: "assistant",
			contentJson: [],
			toolCalls: [],
			historyFallback: { reason: "budget" },
		});
		const older = await narratorService.getPretextDocumentPage(NARRATOR_ID, { beforeSeq: 2 });
		expect(older.messages[0].contentJson[0].text).toBe("hi");
		expect((await narratorService.getHistoryRecovery(NARRATOR_ID)).candidates[0].toolCount).toBe(
			501,
		);
		// Manual management remains available, but neither read mutates the source.
		await narratorService.deleteMessage(NARRATOR_ID, oversized, { skipRevert: true });
		const page = await narratorService.getPretextDocumentPage(NARRATOR_ID, { limit: 10 });
		expect(page.messages.length).toBeGreaterThan(0);
		const after = await narratorService.getHistoryRecovery(NARRATOR_ID);
		expect(after.candidates).toEqual([]);
	});
	test("a bodyless system injection is not reclassified as a user turn", async () => {
		const id = insertMessage({
			seq: 1,
			role: "user",
			contentJson: JSON.stringify(Array(16_385).fill(0)),
		});
		sqlite.run("UPDATE narrator_messages SET origin='system' WHERE id = ?", [id]);
		const page = await narratorService.getPretextDocumentPage(NARRATOR_ID);
		expect(page.messages[0]).toMatchObject({
			id,
			role: "user",
			origin: "system",
			historyFallback: { reason: "budget" },
		});
	});

	test("a byte-limited window is contiguous in either direction and around every target", async () => {
		const ids = Array.from({ length: 9 }, (_, index) =>
			insertMessage({
				seq: index + 1,
				role: "assistant",
				contentJson: JSON.stringify([{ type: "text", text: String(index).repeat(90_000) }]),
			}),
		);
		const read = (args: {
			beforeSeq?: number;
			afterSeq?: number;
			aroundSeq?: number;
			limit?: number;
		}) => narratorService.getPretextDocumentPage(NARRATOR_ID, args);
		for (const forward of [true, false]) {
			let cursor = forward ? 0 : ids.length + 1;
			const seen: string[] = [];
			for (let i = 0; i < ids.length; i++) {
				const page = await read(forward ? { afterSeq: cursor } : { beforeSeq: cursor });
				const batch = page.messages.map((m) => m.id);
				expect(batch.length).toBeGreaterThan(0);
				expect(batch.length).toBeLessThan(ids.length);
				if (page.minSeq === null || page.maxSeq === null) throw new Error("missing page bounds");
				expect(batch).toEqual(ids.slice(page.minSeq - 1, page.maxSeq));
				if (forward) seen.push(...batch);
				else seen.unshift(...batch);
				cursor = forward ? page.maxSeq : page.minSeq;
				if (!(forward ? page.hasNext : page.hasPrev)) break;
			}
			expect(seen).toEqual(ids);
		}
		for (let index = 0; index < ids.length; index++) {
			const page = await read({ aroundSeq: index + 1 });
			const single = await read({ aroundSeq: index + 1, limit: 1 });
			expect(page.messages.find((row) => row.id === ids[index])).toEqual(single.messages[0]);
			expect(page.hasPrev).toBe(page.minSeq !== 1);
			expect(page.hasNext).toBe(page.maxSeq !== ids.length);
		}
	});

	test("ambiguous duplicate tool elements cannot multiply a ledger result after admission", async () => {
		const block = { type: "tool_use", name: "Bash", id: "tu-1-0" };
		const id = insertMessage({
			seq: 1,
			role: "assistant",
			contentJson: JSON.stringify([block, block]),
			toolCount: 1,
		});
		const page = await narratorService.getPretextDocumentPage(NARRATOR_ID);
		expect(page.messages[0]).toMatchObject({
			id,
			historyFallback: { reason: "invalid" },
			contentJson: [],
		});
	});

	test("a single wide JSON container does not hide either neighbour", async () => {
		insertMessage({ seq: 1, role: "user", contentJson: "[]" });
		const target = insertMessage({
			seq: 2,
			role: "assistant",
			contentJson: JSON.stringify(Array(16_385).fill(0)),
		});
		const last = insertMessage({ seq: 3, role: "user", contentJson: "[]" });
		const page = await narratorService.getPretextDocumentPage(NARRATOR_ID, { aroundSeq: 2 });
		expect(page).toMatchObject({ minSeq: 2, maxSeq: 2, hasPrev: true, hasNext: true });
		expect(page.messages[0]).toMatchObject({ id: target, historyFallback: { reason: "budget" } });
		const tail = await narratorService.getPretextDocumentPage(NARRATOR_ID);
		expect(tail.messages.map((row) => row.id)).toEqual([last]);
		expect(tail.messages[0].historyFallback).toBeUndefined();
	});
});
