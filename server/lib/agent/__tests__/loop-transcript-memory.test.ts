import { expect, test } from "bun:test";
import { memoryHolders } from "../../memory/holders";
import { LoopTranscript, trackLoopTranscript } from "../loop-transcript";
import type { DbMessage } from "../provider";

const held = () => {
	const holder = memoryHolders().find(({ name }) => name === "Transcripts of agent runs");
	return [...(holder?.read() ?? [])].filter(([id]) => id === "tracked-run");
};

test("a run's transcript is measurable while it lives, and tracking does not keep it alive", async () => {
	const row = { id: "row", role: "user", contentText: "hi" } as DbMessage;
	let transcript: LoopTranscript | null = new LoopTranscript([row]);
	trackLoopTranscript("tracked-run", transcript);
	expect(held()).toEqual([["tracked-run", transcript.rows]]);

	transcript = null;
	for (let i = 0; i < 20 && held().length > 0; i++) {
		await Bun.sleep(5);
		Bun.gc(true);
	}
	expect(held()).toEqual([]);
});
