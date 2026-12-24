import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { WorkerHandle } from "@server/lib/worker-runtime/lifecycle";
import {
	artifactCodec,
	closeArtifactCodecWorkers,
	resetArtifactCodecWorkersForTests,
} from "./artifacts-codec";

const native = WorkerHandle.thread;
const thread = () => spyOn(WorkerHandle, "thread");
let spawn: ReturnType<typeof thread>;
beforeEach(async () => {
	await resetArtifactCodecWorkersForTests();
	spawn = thread();
});
afterEach(async () => {
	spawn.mockRestore();
	await resetArtifactCodecWorkersForTests();
});

test("the artifact codec validates and emits a closed, byte-precise HTTP projection", async () => {
	const signal = AbortSignal.timeout(5000);
	const js = "const text = '原型';".repeat(30_000);
	const { bytes } = await artifactCodec(
		{ op: "encode", kind: "content", value: { kind: "app", js, css: "", directory: "private" } },
		signal,
	);
	const { data } = await artifactCodec(
		{ op: "decode", bytes, shared: true, response: { title: "Demo", description: "" } },
		signal,
	);
	if (data.kind !== "json") throw new Error("expected encoded canvas");
	expect(JSON.parse(new TextDecoder().decode(data.bytes))).toEqual({
		kind: "app",
		js,
		css: "",
		title: "Demo",
		description: "",
	});
});

for (const mode of ["startup", "runtime", "timeout", "disabled"] as const) {
	test(`artifact codec fails closed on ${mode}, never executing JSON work on the caller`, async () => {
		const job = {
			op: "encode" as const,
			kind: "content" as const,
			value: { kind: "markup", source: "<div/>" },
		};
		if (mode === "disabled") await closeArtifactCodecWorkers();
		else if (mode === "startup")
			spawn.mockImplementation(() => {
				throw new Error("cannot create worker");
			});
		else
			spawn.mockImplementation(() =>
				native(
					`const {parentPort}=require('node:worker_threads');
			parentPort.on('message',()=>{${mode === "runtime" ? "process.exit(3);" : ""}});
			parentPort.postMessage({ready:true});`,
					{ eval: true },
				),
			);
		const encode = spyOn(JSON, "stringify");
		try {
			const signal = AbortSignal.timeout(mode === "timeout" ? 200 : 3000);
			const error = await artifactCodec(job, signal).catch((reason: unknown) => reason);
			if (mode === "timeout") expect(error).toMatchObject({ name: "TimeoutError" });
			else expect(error).toMatchObject({ code: "ARTIFACT_CODEC" });
			expect(encode.mock.calls.some(([value]) => value === job.value)).toBe(false);
			expect(spawn).toHaveBeenCalledTimes(mode === "disabled" ? 0 : 1);
		} finally {
			encode.mockRestore();
		}
	});
}
