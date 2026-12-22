import { parentPort } from "node:worker_threads";
import { ARTIFACT_MAX_BYTES as limits } from "@shared/artifacts";
import type { z } from "zod";
import { manifest, payload, restoreKit } from "./artifacts-payload";

export type CodecJob =
	| { op: "encode"; kind: "content" | "sources"; value: object }
	| { op: "sources"; bytes: Uint8Array }
	| {
			op: "decode";
			bytes: Uint8Array;
			kit?: Uint8Array;
			shared: boolean;
			response?: { title: string; description: string };
	  };
export type CodecResult =
	| {
			op: "encode";
			bytes: Uint8Array<ArrayBuffer>;
			kit?: { digest: string; bytes: Uint8Array<ArrayBuffer> };
	  }
	| { op: "sources"; files: z.infer<typeof manifest> }
	| {
			op: "decode";
			data: z.infer<typeof payload> | { kind: "json"; bytes: Uint8Array<ArrayBuffer> };
	  }
	| { op: "error"; reason: "privateKit" | "tooLarge" | "invalid" };

function processJob(job: CodecJob): CodecResult {
	if (job.op === "encode") {
		const encoder = new TextEncoder();
		const kit = job.kind === "content" && "kit" in job.value && job.value.kit;
		if (kit) {
			const bundle = encoder.encode(JSON.stringify(kit));
			const digest = new Bun.CryptoHasher("sha256").update(bundle).digest("hex");
			const bytes = encoder.encode(JSON.stringify({ ...job.value, kit: { digest } }));
			if (bytes.byteLength + bundle.byteLength > limits.content)
				return { op: "error", reason: "tooLarge" };
			return { op: "encode", bytes, kit: { digest, bytes: bundle } };
		}
		const bytes = encoder.encode(JSON.stringify(job.value));
		if (bytes.byteLength > limits[job.kind]) return { op: "error", reason: "tooLarge" };
		return { op: "encode", bytes };
	}
	const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(job.bytes));
	if (job.op === "sources") return { op: "sources", files: manifest.parse(parsed) };
	const data = payload.parse(job.kit ? restoreKit(parsed, job.kit) : parsed);
	if (data.kind !== "file") {
		// A kit contains the project's entire registry and setup, not just the visible tags.
		if (job.shared && data.kit) return { op: "error", reason: "privateKit" };
		if (job.response) {
			const { title, description } = job.response;
			const bytes = new TextEncoder().encode(JSON.stringify({ ...data, title, description }));
			if (bytes.byteLength > limits.content) return { op: "error", reason: "tooLarge" };
			return { op: "decode", data: { kind: "json", bytes } };
		}
	}
	return { op: "decode", data };
}

parentPort?.on("message", ({ requestId, job }: { requestId: string; job: CodecJob }) => {
	let result: CodecResult;
	try {
		result = processJob(job);
	} catch {
		result = { op: "error", reason: "invalid" };
	}
	const bytes =
		result.op === "encode"
			? result.bytes
			: result.op === "decode" && result.data.kind === "json"
				? result.data.bytes
				: undefined;
	const transfer = bytes ? [bytes.buffer] : [];
	if (result.op === "encode" && result.kit) transfer.push(result.kit.bytes.buffer);
	parentPort?.postMessage({ requestId, result }, transfer);
});
parentPort?.postMessage({ ready: true });
