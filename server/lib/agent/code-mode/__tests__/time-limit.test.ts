import { expect, test } from "bun:test";
import { startTimeLimit } from "../time-limit";

test("runs out after the given time", async () => {
	let expired = false;
	startTimeLimit(30, () => {
		expired = true;
	});
	await Bun.sleep(150);
	expect(expired).toBe(true);
});

test("the clock stands still while any question is open, and goes on after the last", async () => {
	let expired = false;
	const limit = startTimeLimit(200, () => {
		expired = true;
	});
	const long = limit.whileAsking(() => Bun.sleep(400));
	await limit.whileAsking(() => Bun.sleep(20));
	await long;
	expect(expired).toBe(false);
	await Bun.sleep(400);
	expect(expired).toBe(true);
});

test("once stopped it never runs out, also when a question is answered later", async () => {
	let expired = false;
	const limit = startTimeLimit(20, () => {
		expired = true;
	});
	const asked = limit.whileAsking(() => Bun.sleep(30));
	limit.stop();
	await asked;
	await Bun.sleep(100);
	expect(expired).toBe(false);
});
