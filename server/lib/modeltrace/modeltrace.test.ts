import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { loadDetector } from "lmfpd-sdk";
import { WorkerHandle } from "../worker-runtime/lifecycle";
import { analyzeModelTrace, buildModelTraceChallenges, MODELTRACE_MAX_TEXT_LENGTH } from "./index";
import { createNumberCounter, MODELTRACE_MAX_NUMBERS } from "./protocol";
import { makeModelTraceRunner } from "./worker-client";

function sample(
	expected_count: number,
	step: (i: number) => number = (i) => (i % 2 ? 9 + (i % 40) : 200 + (i % 100)),
) {
	return {
		text: Array.from({ length: expected_count }, (_, i) => step(i)).join(", "),
		expected_count,
	};
}

const full = [sample(298), sample(300), sample(309)];

test("embedded assets match the pinned dubias data commit and include GPT-6.3", async () => {
	// Upstream: Ikaleio/dubias at dbd87fdc57e20a7f4409e54f24009154968ee680.
	const read = (name: string) => Bun.file(join(import.meta.dir, name));
	const sha256 = (content: string | ArrayBuffer) => Bun.CryptoHasher.hash("sha256", content, "hex");
	expect(sha256(await read("shared_detector.bin").arrayBuffer())).toBe(
		"0dd5c242c23eeda1b936e200faaf665e54fca95e2787065127c005e6dd346236",
	);
	// The bank is kept on one line, because every binary embeds it. Indenting it again gives back
	// upstream's file byte for byte.
	const text = await read("unified_bank.json").text();
	const bank = JSON.parse(text) as { models: Array<{ id: string }> };
	expect(text).toBe(JSON.stringify(bank));
	expect(sha256(`${JSON.stringify(bank, null, 2)}\n`)).toBe(
		"b0b76b0c7b192b7e8a3fea3becb1245fd321e0f2c7c5e90215a7861d90690845",
	);
	expect(bank.models.some(({ id }) => id === "gpt-6.3-astra")).toBe(true);
});

test("generates one upstream challenge and asks the current model not to delegate", () => {
	const challenges = buildModelTraceChallenges();
	expect(challenges).toHaveLength(1);
	for (const { prompt, expectedCount } of challenges) {
		expect(expectedCount).toBeGreaterThanOrEqual(292);
		expect(expectedCount).toBeLessThanOrEqual(332);
		expect(prompt).toContain(String(expectedCount));
		expect(prompt).toContain("without tools, code execution, or delegation");
	}
});

test("generates three distinct challenges for calibration", () => {
	const challenges = buildModelTraceChallenges(3);
	expect(challenges).toHaveLength(3);
	expect(new Set(challenges.map(({ expectedCount }) => expectedCount)).size).toBe(3);
});

test("real Worker returns SDK decisions and softmax weights normalized over the full reference bank", async () => {
	const scored = await makeModelTraceRunner()(full);
	expect(scored.decision).toBe("scored");
	expect(scored.results).toHaveLength(5);
	expect(scored.results[0]?.probability).toBeGreaterThan(0);

	const partial = await makeModelTraceRunner()([
		full[0],
		{ text: "I cannot comply.", expected_count: 300 },
	]);
	expect(partial.decision).toBe("partial");
	expect(partial.acceptedSampleIndexes).toEqual([0]);
	expect(scored.acceptedSampleIndexes).toEqual([0, 1, 2]);
	expect(partial.results).toHaveLength(5);
	const sdk = await loadDetector({ source: import.meta.dir });
	const source = sdk.analyze([full[0]]).results;
	const best = Math.max(...source.map(({ score }) => score));
	const weights = source.map(({ score }) => Math.exp(score - best));
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	expect(source.length).toBeGreaterThan(5);
	partial.results.forEach(({ model, probability }, index) => {
		expect(model).toBe(source[index].model);
		expect(probability).toBeCloseTo(weights[index] / total, 15);
	});
	expect(partial.results.reduce((sum, row) => sum + (row.probability ?? 0), 0)).toBeLessThan(1);

	expect(await makeModelTraceRunner()([{ text: "I cannot comply.", expected_count: 300 }])).toEqual(
		{ decision: "unscorable", results: [], acceptedSampleIndexes: [] },
	);
	expect(await makeModelTraceRunner()([sample(300, (i) => i + 1)])).toEqual({
		decision: "not_model",
		acceptedSampleIndexes: [0],
		results: [],
	});
});

test("public adapter won't score an oversized sample", async () => {
	const result = await analyzeModelTrace(
		[{ text: "1".repeat(MODELTRACE_MAX_TEXT_LENGTH + 1), expected_count: 300 }],
		"en",
	);
	expect(result).toEqual({
		type: "modeltrace_result",
		decision: "unscorable",
		results: [],
		error: "Number samples exceed detection limits.",
	});
});

function fakeWorker(onPost: (worker: EventEmitter) => void = () => {}) {
	let exit!: (code: number) => void;
	let stopCalls = 0;
	const worker = Object.assign(new EventEmitter(), { postMessage: () => onPost(worker) });
	const done = new Promise<number>((resolve) => {
		exit = resolve;
	});
	const handle = new WorkerHandle(worker as unknown as Worker, done, () => {
		stopCalls++;
	});
	return {
		handle,
		exit,
		get stopCalls() {
			return stopCalls;
		},
	};
}

test("disabled and startup failures never rank otherwise scoreable answers", async () => {
	let launches = 0;
	const launch = async () => {
		launches++;
		throw new Error("injected startup fault");
	};
	await expect(makeModelTraceRunner({ launch, disabled: () => true })(full)).rejects.toHaveProperty(
		"name",
		"Disabled",
	);
	expect(launches).toBe(0);
	await expect(makeModelTraceRunner({ launch })(full)).rejects.toHaveProperty(
		"name",
		"StartFailed",
	);
	expect(launches).toBe(1);
});

for (const [name, fault] of [
	["crash", (worker: EventEmitter) => worker.emit("error", new Error("injected crash"))],
	[
		"malformed result",
		(worker: EventEmitter) =>
			worker.emit("message", {
				type: "ranked",
				ranking: {
					decision: "partial",
					results: [{ model: "bad", displayName: "bad", probability: 1.01 }],
				},
			}),
	],
	[
		"invalid accepted sample indices",
		(worker: EventEmitter) =>
			worker.emit("message", {
				type: "ranked",
				ranking: { decision: "unscorable", results: [], acceptedSampleIndexes: [0, 0] },
			}),
	],
	["load failure", (worker: EventEmitter) => worker.emit("message", { type: "unavailable" })],
] as const) {
	test(`${name} never ranks otherwise scoreable answers`, async () => {
		const fake = fakeWorker(fault);
		try {
			await expect(
				makeModelTraceRunner({ launch: async () => fake.handle })(full),
			).rejects.toHaveProperty("name", "WorkerFailed");
			expect(fake.stopCalls).toBe(1);
		} finally {
			fake.exit(1);
		}
	});
}

test("timeout and cancellation terminate the worker without returning a rank or freeing its slot before exit", async () => {
	const fake = fakeWorker();
	const run = makeModelTraceRunner({ launch: async () => fake.handle, timeoutMs: 20 });
	try {
		await expect(run(full)).rejects.toHaveProperty("code", "TASK_QUEUE_TIMEOUT");
		expect(fake.stopCalls).toBe(1);
		await expect(run(full)).rejects.toHaveProperty("code", "TASK_QUEUE_FULL");
	} finally {
		fake.exit(1);
	}
	const { promise: posted, resolve } = Promise.withResolvers<void>();
	const cancelled = fakeWorker(() => resolve());
	try {
		const signal = new AbortController();
		const request = makeModelTraceRunner({ launch: async () => cancelled.handle })(
			full,
			signal.signal,
		);
		await posted;
		signal.abort();
		await expect(request).rejects.toHaveProperty("name", "AbortError");
		expect(cancelled.stopCalls).toBe(1);
	} finally {
		cancelled.exit(1);
	}
});

test("the number counter counts digit runs once across stream chunks", () => {
	expect(MODELTRACE_MAX_NUMBERS).toBe(1000);
	const count = createNumberCounter();
	expect(count("")).toBe(0);
	expect(count("[12, 3")).toBe(2);
	// "34" continues the number that ended the previous chunk.
	expect(count("4, 56")).toBe(3);
	expect(count("\n7 and 8x9")).toBe(6);
	expect(count("no digits")).toBe(6);
	expect(count("0")).toBe(7);
	// Matches the detector's own `\d+` tokens for a whole reply.
	const text = "1, 22; 333\n4444 abc 5";
	const whole = createNumberCounter()(text);
	expect(whole).toBe(text.match(/\d+/g)?.length ?? 0);
});
