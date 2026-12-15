/**
 * A checkpoint writes only what changed (docs/BLOCK_STORAGE-DESIGN.md P3f): a streaming
 * checkpoint syncs only the envelope's last block (`syncTail`), a seal turns the open rows
 * in place (`sealEnvelopeNow`), a reasoning item's translation is patched on its own row
 * (`patchReasoningState`), and a step's flat text and character segments are written once,
 * at its seal (`settleStepText`).
 *
 * Each shortcut must leave exactly the rows its full path leaves: the same recorded
 * checkpoints are replayed with the shortcuts on and off, and compared row by row.
 */

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { measureMessageCharacters } from "../../lib/context-characters";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const { narratorPersistence } = await import("../narrator-persistence");
const { settings } = await import("../../lib/settings");
const blockSync = await import("../narrator-block-sync");
const { blockSyncFastPaths: fast } = blockSync;

const NOW = "2026-12-15T00:00:00.000Z";

beforeEach(() => {
	settings.narratorBlocks.compactJson = true;
	fast.enabled = true;
	cleanDb(sqlite);
	for (const id of ["n1", "n2"])
		sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)", [
			id,
			`Narrator ${id}`,
			NOW,
			NOW,
		]);
});
afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	fast.enabled = true;
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

type Item = Parameters<typeof narratorStore.writeStepItem>[2];

/**
 * A recorded step: reasoning and text revisions, calls, an id-less text, and items whose
 * `outputIndex` places them before the last block (which only the full sync can write).
 */
const CHECKPOINTS: Item[] = [
	{ type: "reasoning", id: "r1", text: "Weigh", revision: 1, completed: false, outputIndex: 0 },
	{
		type: "reasoning",
		id: "r1",
		text: "Weighing the plums",
		revision: 2,
		completed: false,
		outputIndex: 0,
	},
	{
		type: "reasoning",
		id: "r1",
		text: "Weighing the plums.",
		revision: 3,
		completed: true,
		outputIndex: 0,
	},
	{ type: "text", id: "t1", text: "The", revision: 1, completed: false, outputIndex: 1 },
	{ type: "text", id: "t1", text: "The orchard", revision: 2, completed: false, outputIndex: 1 },
	{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/a.md" }, outputIndex: 2 },
	{ type: "reasoning", id: "r2", text: "Again", revision: 1, completed: false, outputIndex: 3 },
	{
		type: "reasoning",
		id: "r2",
		text: "Again, slower",
		revision: 2,
		completed: false,
		outputIndex: 3,
	},
	// Rewrites an earlier block: the full sync.
	{
		type: "text",
		id: "t1",
		text: "The orchard rows",
		revision: 3,
		completed: true,
		outputIndex: 1,
	},
	{ type: "tool_use", id: "c2", name: "Read", input: { file_path: "/b.md" }, outputIndex: 4 },
	{ type: "text", text: "A note without an id." },
	// Sorted in before the id-less note: the full sync.
	{ type: "tool_use", id: "c3", name: "Read", input: { file_path: "/c.md" }, outputIndex: 5 },
	{ type: "text", id: "t2", text: "Done", revision: 1, completed: false },
	{ type: "text", id: "t2", text: "Done here", revision: 2, completed: false },
];

/** Everything a sync writes for one envelope, with row ids replaced by ordinals. */
function snapshot(messageId: string) {
	const blocks = sqlite
		.prepare(
			`SELECT id, ordinal, kind, subtype, phase, revision, wire_id, model_chars, byte_size,
				completed_at IS NULL AS streaming, model_text, payload, state, ledger_revision
			 FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal`,
		)
		.all(messageId) as Array<Record<string, unknown> & { id: string; ledger_revision: unknown }>;
	const ordinalOf = new Map(blocks.map((block, index) => [block.id, index]));
	const callOrdinal = new Map(
		(
			sqlite
				.prepare("SELECT id, tool_use_id AS wire FROM narrator_tool_calls WHERE message_id = ?")
				.all(messageId) as Array<{ id: string; wire: string }>
		).map((call) => [call.id, call.wire]),
	);
	return {
		blocks: blocks.map(({ id: _id, ledger_revision, ...block }) => ({
			...block,
			// `<attempt id>:<model revision>`: the attempt is named by its call.
			ledger_revision:
				typeof ledger_revision === "string"
					? ledger_revision.replace(/^[^:]+/, (id) => callOrdinal.get(id) ?? id)
					: ledger_revision,
		})),
		assets: (
			sqlite
				.prepare(
					`SELECT a.block_id AS block, a.asset_id AS asset, a.role FROM narrator_block_assets a
					 JOIN narrator_blocks b ON b.id = a.block_id WHERE b.message_id = ?`,
				)
				.all(messageId) as Array<{ block: string; asset: string; role: string }>
		)
			.map((asset) => ({ ...asset, block: ordinalOf.get(asset.block) }))
			.sort((a, b) => `${a.block}:${a.asset}`.localeCompare(`${b.block}:${b.asset}`)),
		ledger: (
			sqlite
				.prepare(
					"SELECT tool_use_id AS wire, block_id AS block FROM narrator_tool_calls WHERE message_id = ? ORDER BY tool_use_id",
				)
				.all(messageId) as Array<{ wire: string; block: string | null }>
		).map((call) => ({ ...call, block: call.block ? ordinalOf.get(call.block) : null })),
		envelope: sqlite
			.prepare(
				`SELECT body_bytes, blocks_content_hash, body_rows_only, content_text,
					context_chars_json, state_revision
				 FROM narrator_messages WHERE id = ?`,
			)
			.get(messageId),
		queued: !!sqlite
			.prepare("SELECT 1 FROM narrator_block_sync_queue WHERE message_id = ?")
			.get(messageId),
	};
}

/** The rows exactly as stored, ids and timestamps included. */
function stored(messageId: string) {
	return sqlite
		.prepare("SELECT * FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
		.all(messageId);
}

/** Replay the recorded step on a narrator; a snapshot after every checkpoint and the seal. */
async function replay(narratorId: string, { shortcuts }: { shortcuts: boolean }) {
	fast.enabled = shortcuts;
	try {
		const step = await narratorStore.openStep(narratorId, { uuid: "u", session_id: "s" });
		const snapshots: unknown[] = [];
		for (const [index, item] of CHECKPOINTS.entries()) {
			await narratorStore.writeStepItem(step.id, narratorId, item, { attemptId: "a1" });
			if (index === 6) {
				// A ledger write outside the store queues the envelope: the next checkpoint
				// cannot rely on its rows and takes the full sync.
				sqlite.run(
					"UPDATE narrator_tool_calls SET status = 'running' WHERE message_id = ? AND tool_use_id = 'c1'",
					[step.id],
				);
			}
			snapshots.push(snapshot(step.id));
			if (shortcuts) {
				// A full streaming sync over what the shortcut wrote changes nothing.
				const before = stored(step.id);
				if (!snapshot(step.id).queued)
					sqlite.transaction(() => blockSync.syncEnvelopeNow(step.id, "streaming"))();
				expect(stored(step.id)).toEqual(before);
			}
		}
		await narratorStore.sealStepMeta(step.id, { durationMs: 5 });
		snapshots.push(snapshot(step.id));
		return { stepId: step.id, snapshots };
	} finally {
		fast.enabled = true;
	}
}

describe("checkpoints write only the changed block", () => {
	test("the tail sync and the seal in place leave the rows the full syncs leave", async () => {
		const counted = { tail: fast.tail, seal: fast.seal };
		const quick = await replay("n1", { shortcuts: true });
		const tails = fast.tail - counted.tail;
		expect(tails).toBeGreaterThanOrEqual(8);
		expect(fast.seal - counted.seal).toBe(1);
		const full = await replay("n2", { shortcuts: false });
		expect(fast.tail - counted.tail).toBe(tails);
		expect(quick.snapshots).toEqual(full.snapshots);
		// The seal turned the items still streaming into interrupted ones.
		const phases = sqlite
			.prepare(
				"SELECT kind, phase FROM narrator_blocks WHERE message_id = ? AND phase = 'open' AND kind <> 'tool'",
			)
			.all(quick.stepId);
		expect(phases).toEqual([]);
	});

	test("an appended item is a new row; a revision rewrites only the last row", async () => {
		const step = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "text",
			id: "t1",
			text: "First",
			completed: true,
		});
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "reasoning",
			id: "r1",
			text: "Hm",
			revision: 1,
			completed: false,
		});
		const [first, second] = stored(step.id) as Array<{ id: string; revision: number }>;
		const tails = fast.tail;
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "reasoning",
			id: "r1",
			text: "Hmm, yes",
			revision: 2,
			completed: false,
		});
		expect(fast.tail).toBe(tails + 1);
		const after = stored(step.id) as Array<{ id: string; revision: number; payload: string }>;
		expect(after[0]).toEqual(first as (typeof after)[number]);
		expect(after[1].id).toBe(second.id);
		expect(after[1].revision).toBe(second.revision + 1);
		expect(after[1].payload).toContain("Hmm, yes");
	});
});

describe("a step's flat text is written at its seal", () => {
	const flatText = (messageId: string) =>
		sqlite
			.prepare(
				"SELECT content_text AS text, context_chars_json AS chars FROM narrator_messages WHERE id = ?",
			)
			.get(messageId) as { text: string | null; chars: string | null };

	async function step(narratorId = "n1") {
		const opened = await narratorStore.openStep(narratorId, { uuid: "u", session_id: "s" });
		await narratorStore.writeStepItem(opened.id, narratorId, {
			type: "text",
			id: "t1",
			text: "Plums",
			completed: true,
		});
		await narratorStore.writeStepItem(opened.id, narratorId, {
			type: "reasoning",
			id: "r1",
			text: "Weighing",
			revision: 1,
			completed: false,
		});
		await narratorStore.writeStepItem(opened.id, narratorId, {
			type: "text",
			id: "t2",
			text: "and pears",
			revision: 1,
			completed: false,
		});
		return opened.id;
	}

	const expected = (messageId: string) => {
		const body = sqlite.transaction(() => {
			const row = sqlite
				.prepare("SELECT payload, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
				.all(messageId) as Array<{ payload: string; state: string | null }>;
			return row.flatMap((block) => (JSON.parse(block.payload) as { raw: unknown[] }).raw);
		})();
		return {
			text: "Plums\nand pears",
			chars: JSON.stringify(measureMessageCharacters("assistant", body)),
		};
	};

	test("checkpoints leave both columns owed; the seal writes them", async () => {
		const id = await step();
		expect(flatText(id)).toEqual({ text: null, chars: null });
		await narratorStore.sealStepMeta(id, {});
		expect(flatText(id)).toEqual(expected(id));
		// Written once: a second seal finds nothing owed.
		await narratorStore.sealStepMeta(id, {});
		expect(flatText(id)).toEqual(expected(id));
	});

	test("readers of the latest text read an unsealed step's body", async () => {
		const { narratorService } = await import("../narrator-service");
		const id = await step();
		expect(flatText(id).text).toBeNull();
		expect(await narratorService.getLatestAssistantTextAndId("n1")).toEqual({
			id,
			text: "Plums\nand pears",
		});
		const recent = await narratorService.getRecentMessages("n1", 4);
		expect(recent.map((message) => [message.id, message.contentText])).toEqual([
			[id, "Plums\nand pears"],
		]);
		expect(recent[0]).not.toHaveProperty("textOwed");
	});

	test("a converted textless step with no stats does not use up a reader's limit", async () => {
		const { narratorService } = await import("../narrator-service");
		const first = await step();
		await narratorStore.sealStepMeta(first, {});
		for (const call of ["c1", "c2", "c3"]) {
			const opened = await narratorStore.openStep("n1", { uuid: call, session_id: "s" });
			await narratorStore.writeStepItem(opened.id, "n1", {
				type: "tool_use",
				id: call,
				name: "Read",
				input: { file_path: `/${call}.md` },
			});
			await narratorStore.sealStepMeta(opened.id, {});
			// As a history conversion leaves it: block format, stats never filled.
			sqlite.run("UPDATE narrator_messages SET context_chars_json = NULL WHERE id = ?", [
				opened.id,
			]);
		}
		const recent = await narratorService.getRecentMessages("n1", 2);
		expect(recent.map((message) => [message.id, message.contentText])).toEqual([
			[first, "Plums\nand pears"],
		]);
	});

	test("a kept partial's seal writes them too", async () => {
		const id = await step();
		narratorStore.sealStep(id);
		expect(flatText(id)).toEqual(expected(id));
	});

	test("a restart writes what a crash left owed", async () => {
		const open = await step();
		// A step with no item left streaming, in a run the crash left running.
		const quiet = await narratorStore.openStep("n2", { uuid: "u", session_id: "s" });
		await narratorStore.writeStepItem(quiet.id, "n2", {
			type: "text",
			id: "t1",
			text: "Quiet",
			completed: true,
		});
		sqlite.run(
			"INSERT INTO narrator_turns (id, narrator_id, status, started_at) VALUES ('turn', 'n2', 'running', ?)",
			[NOW],
		);
		sqlite.run("UPDATE narrator_messages SET turn_id = 'turn' WHERE id = ?", [quiet.id]);
		expect(flatText(quiet.id)).toEqual({ text: null, chars: null });
		blockSync.recoverBlockStorage();
		blockSync.stopBlockSyncSweep();
		expect(flatText(open).text).toBe("Plums\nand pears");
		expect(flatText(open).chars).not.toBeNull();
		expect(flatText(quiet.id).text).toBe("Quiet");
		expect(flatText(quiet.id).chars).not.toBeNull();
	});

	test("legacy-format steps keep writing them per checkpoint", async () => {
		settings.narratorBlocks.write = false;
		try {
			const opened = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
			await narratorStore.writeStepItem(opened.id, "n1", {
				type: "text",
				id: "t1",
				text: "Plums",
				completed: true,
			});
			expect(flatText(opened.id).text).toBe("Plums");
			expect(flatText(opened.id).chars).not.toBeNull();
		} finally {
			settings.narratorBlocks.write = true;
		}
	});
});

describe("a reasoning translation is patched on its own row", () => {
	async function translated(narratorId: string, shortcuts: boolean, rowsOnly = true) {
		const opened = await narratorStore.openStep(narratorId, { uuid: "u", session_id: "s" });
		const text = "Weighing the plums.";
		for (const item of [
			{ type: "text", id: "t1", text: "Plums", completed: true },
			{ type: "reasoning", id: "r1", text, revision: 1, completed: true },
			{ type: "text", id: "t2", text: "Pears", completed: true },
		] as Item[])
			await narratorStore.writeStepItem(opened.id, narratorId, item);
		await narratorStore.sealStepMeta(opened.id, {});
		settings.narratorBlocks.compactJson = rowsOnly;
		fast.enabled = shortcuts;
		try {
			const part = {
				id: "p1",
				generation: "g1",
				start: 0,
				end: text.length,
				sourceText: text,
				translatedText: "Pesando las ciruelas.",
			};
			expect(narratorPersistence.patchReasoningTranslationRange(opened.id, "r1", text, part)).toBe(
				true,
			);
			// The same part again changes nothing.
			expect(narratorPersistence.patchReasoningTranslationRange(opened.id, "r1", text, part)).toBe(
				false,
			);
			expect(
				await narratorPersistence.patchReasoningTranslation(opened.id, 0, "Pesando.", {
					id: "r1",
					text,
				}),
			).toBe(true);
		} finally {
			fast.enabled = true;
		}
		return snapshot(opened.id);
	}

	test("the targeted patch leaves what the whole-body patch leaves", async () => {
		const states = fast.state;
		const quick = await translated("n1", true);
		expect(fast.state - states).toBe(2);
		const full = await translated("n2", false);
		expect(fast.state - states).toBe(2);
		expect(quick).toEqual(full);
		expect(JSON.stringify(quick.blocks[1])).toContain("Pesando las ciruelas.");
	});

	test("with rows-only writes off it takes the whole-body patch, which restores the column", async () => {
		const states = fast.state;
		const quick = await translated("n1", true, false);
		const full = await translated("n2", false, false);
		expect(fast.state - states).toBe(0);
		expect(quick).toEqual(full);
		expect(quick.envelope).toMatchObject({ body_rows_only: 0 });
	});
});
