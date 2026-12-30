import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/** Module mocks live in a subprocess so neither a DB nor other tests' transports are touched. */
test("remote bounded file RPCs negotiate features and preserve deadlines, cancellation and generation", async () => {
	const backendPath = fileURLToPath(new URL("./executor-backend.ts", import.meta.url));
	const connectionPath = fileURLToPath(new URL("./device-connection-service.ts", import.meta.url));
	const settingsPath = fileURLToPath(new URL("../lib/settings/index.ts", import.meta.url));
	const source = `
import { mock } from "bun:test";
import assert from "node:assert/strict";
const features = new Set();
const calls = [];
let currentGeneration = 7;
let hang = false;
let conditionalResult = { applied: true };
let conditionalError = null;
mock.module(${JSON.stringify(settingsPath)}, () => ({ settings: { devices: { maxRpcBytes: 1048576, rpcTimeoutMs: 10000 } } }));
mock.module(${JSON.stringify(connectionPath)}, () => ({
  hasDeviceProtocolFeature: (_id, feature) => features.has(feature),
  getDeviceConnectionGeneration: () => currentGeneration,
  sendRpc: async (id, method, params, opts) => {
    calls.push({id, method, params, opts});
    assert.equal(opts.expectedConnectionGeneration, 7);
    if (opts.expectedConnectionGeneration !== currentGeneration) throw new Error("generation changed");
    for (const feature of opts.requiredFeatures ?? []) if (!features.has(feature)) throw Object.assign(new Error("unsupported " + feature), { name: "DeviceCapabilityError" });
    if (hang) return new Promise((_resolve, reject) => opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true }));
    if (method === "fs.writeConditional") {
      if (conditionalError) throw conditionalError;
      return conditionalResult;
    }
    if (method === "glob") return { matches: ["file.ts"], truncated: true };
    if (method === "fs.stat") return { exists: true, isFile: true, isDirectory: false, size: 2, resolvedPath: "/work/file.ts" };
    if (params.path === "/work/large.txt") {
      const meta = { totalSize: 6000000, resolvedPath: params.path };
      if (method === "fs.read") return { ...meta, dataB64: "aGVhZA==", truncated: true };
      if (method === "fs.readLines") return { ...meta, dataB64: "dGFpbA==", lineCount: 1, truncated: false };
    }
    if (method === "fs.read") return { dataB64: "b2s=", totalSize: 2, truncated: false, resolvedPath: "/work/file.ts" };
    if (method === "fs.write") return {};
    throw new Error("Unexpected RPC " + method);
  }
}));
const { ExecutorBackend } = await import(${JSON.stringify(backendPath)});
const backend = new ExecutorBackend("DeviceCase", { connectionGeneration: 7, defaultCwd: "/work", platform: {os: "linux", arch: "x64"}, supportsFsStatResolvedPath: true, supportsFsReadAtomicResolvedPath: true, supportsFsWriteAtomicResolvedPath: true });
const abort = new AbortController();
await assert.rejects(backend.glob("**/*", {cwd: "/work", timeoutMs: 1500}), /unsupported glob.bounded.v1/);
features.add("glob.bounded.v1");
const matches = await backend.glob("**/*", {cwd: "/work", timeoutMs: 1500, maxBytes: 128 * 1024, maxResults: 51, signal: abort.signal, query: "file", includeDirectories: true});
assert.equal(matches.truncated, true);
let sent = calls.at(-1);
assert.equal(sent.id, "DeviceCase"); assert.equal(sent.opts.signal, abort.signal);
assert.equal(sent.opts.timeoutMs, 1500); assert.equal(sent.params.timeoutMs, 1500);
assert.equal(sent.params.query, "file"); assert.equal(sent.params.maxBytes, 128 * 1024);
assert.equal(sent.params.includeDirectories, true);
assert.deepEqual(sent.opts.requiredFeatures, ["glob.bounded.v1"]);
features.add("fs.stat.resolved-path.v1");
await backend.statFile("/work/file.ts", {signal: abort.signal, timeoutMs: 500});
assert.equal(calls.at(-1).opts.signal, abort.signal); assert.equal(calls.at(-1).opts.timeoutMs, 500);
features.add("fs.read.atomic-resolved-path.v1");
assert.equal(backend.supportsFsReadBounded, false);
await assert.rejects(backend.readFileBytes("/work/file.ts", {expectedResolvedPath: "/work/file.ts", timeoutMs: 1000}), /unsupported fs.read.bounded.v1/);
features.add("fs.read.bounded.v1"); assert.equal(backend.supportsFsReadBounded, true);
await backend.readFileBytes("/work/file.ts", {expectedResolvedPath: "/work/file.ts", timeoutMs: 1000, signal: abort.signal, maxBytes: 1048576});
sent = calls.at(-1); assert.equal(sent.opts.timeoutMs, 1000); assert.equal(sent.params.timeoutMs, 1000);
assert.deepEqual(sent.opts.requiredFeatures, ["fs.read.atomic-resolved-path.v1", "fs.read.bounded.v1"]);
await assert.rejects(backend.readFileBytes("/work/file.ts", { offset: 0, maxBytes: 262144, timeoutMs: 1000 }), /unsupported fs.read.offset.v1/);
features.add("fs.read.offset.v1");
await backend.readFileBytes("/work/file.ts", { offset: 262144, maxBytes: 262144, expectedResolvedPath: "/work/file.ts", timeoutMs: 1000, signal: abort.signal });
sent = calls.at(-1);
assert.equal(sent.params.offset, 262144);
assert.equal(sent.params.maxBytes, 262144);
assert.deepEqual(sent.opts.requiredFeatures, ["fs.read.atomic-resolved-path.v1", "fs.read.bounded.v1", "fs.read.offset.v1"]);
const late = { startLine: 60000, maxLines: 1, maxBytes: 1024, expectedResolvedPath: "/work/large.txt", detectEncoding: true, signal: abort.signal };
await assert.rejects(backend.readLines("/work/large.txt", late), /Upgrade the executor/);
features.add("fs.read.lines.v1");
const tail = await backend.readLines("/work/large.txt", late);
assert.equal(Buffer.from(tail.bytes).toString(), "tail");
assert.equal(tail.encoding, "utf-8");
sent = calls.at(-1);
assert.equal(sent.method, "fs.readLines");
assert.equal(sent.params.startLine, 60000);
assert.equal(sent.params.detectEncoding, undefined);
assert.equal(sent.opts.signal, abort.signal);
assert.deepEqual(sent.opts.requiredFeatures, ["fs.read.lines.v1", "fs.read.atomic-resolved-path.v1"]);
features.add("fs.write.atomic-resolved-path.v1");
await backend.writeFileBytes("/work/file.ts", Buffer.from("raw"), { expectedResolvedPath: "/work/file.ts", signal: abort.signal, timeoutMs: 750 });
sent = calls.at(-1);
assert.equal(sent.method, "fs.write");
assert.equal(sent.opts.signal, abort.signal);
assert.equal(sent.opts.timeoutMs, 750);
assert.equal(sent.params.expectedResolvedPath, "/work/file.ts");
assert.equal(sent.params.dataB64, "cmF3");
assert.equal(sent.params.exclusive, undefined);
assert.deepEqual(sent.opts.requiredFeatures, ["fs.write.atomic-resolved-path.v1"]);
await backend.writeFileBytes("/work/file.ts", Buffer.from("raw"));
assert.equal(calls.at(-1).opts.signal, undefined);
assert.equal(calls.at(-1).opts.timeoutMs, undefined);
features.add("fs.mkdir.exclusive.v1");
features.add("fs.create.bound-parent.v1");
const exclusiveAbort = new AbortController();
await backend.writeFileBytes("/work/new.ts", Buffer.from("new"), { exclusive: true, expectedResolvedPath: "/work/new.ts", signal: exclusiveAbort.signal, timeoutMs: 800 });
sent = calls.at(-1);
assert.notEqual(sent.opts.signal, exclusiveAbort.signal);
assert.equal(sent.opts.signal.aborted, false);
assert.equal(sent.opts.timeoutMs, 800);
assert.equal(sent.params.timeoutMs, 800);
assert.equal(sent.params.exclusive, true);
exclusiveAbort.abort();
assert.equal(sent.opts.signal.aborted, true);
hang = true;
const writeAbort = new AbortController();
const pendingWrite = backend.writeFileBytes("/work/file.ts", Buffer.from("raw"), { signal: writeAbort.signal, timeoutMs: 600 });
writeAbort.abort(new Error("cancel queued write"));
await assert.rejects(pendingWrite, /cancel queued write/);
hang = false;
const writeOpts = { expectedBytes: Buffer.from("ok"), expectedResolvedPath: "/work/file.ts", signal: abort.signal, timeoutMs: 800 };
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts), /upgrade/);
features.add("fs.write.conditional.v1");
await backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts);
sent = calls.at(-1); assert.equal(sent.opts.timeoutMs, 800); assert.equal(sent.opts.signal, abort.signal);
assert.equal(sent.params.expectedDataB64, "b2s="); assert.deepEqual(sent.opts.requiredFeatures, ["fs.write.conditional.v1"]);
conditionalResult = { applied: false, conflict: true };
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts), (err) => {
  assert.equal(err.message, "Conditional write conflict: file changed; preview again before retrying");
  assert.equal(err.diskOutcome, "conflict");
  assert.equal(err.code, undefined);
  return true;
});
conditionalResult = { applied: true };
conditionalError = new Error("RPC fs.writeConditional to device DeviceCase timed out after 800ms");
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts), (err) => {
  assert.match(err.message, /outcome is unknown/);
  assert.equal(err.cause, conditionalError);
  assert.equal(err.diskOutcome, undefined);
  return true;
});
// Transport error wording is not a trusted conflict result from the executor.
conditionalError = new Error("Conditional write conflict: untrusted transport error text");
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts), (err) => {
  assert.equal(err.diskOutcome, undefined);
  return true;
});
conditionalError = new Error("conditional replacement cannot safely preserve complete Windows security metadata; original file retained");
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts), (err) => {
  assert.match(err.message, /outcome is unknown/);
  assert.match(err.message, /cannot safely preserve complete Windows security metadata/);
  assert.equal(err.cause, conditionalError);
  return true;
});
conditionalError = new Error("x".repeat(4096));
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", Buffer.from("next"), writeOpts), (err) => {
  assert.ok(err.message.length < 1300);
  return true;
});
conditionalError = null;
await assert.rejects(backend.conditionalWriteFileBytes("/work/file.ts", new Uint8Array(2000001), writeOpts), /limit/);
hang = true;
const pending = backend.glob("**/*", {cwd: "/work", timeoutMs: 1500, signal: abort.signal});
abort.abort(new Error("cancel scan")); await assert.rejects(pending, /cancel scan/);
hang = false; currentGeneration++;
await assert.rejects(backend.glob("**/*", {cwd: "/work", timeoutMs: 1500}), /generation changed/);
console.log("bounded RPC assertions passed");
`;
	const proc = Bun.spawn([process.execPath, "--eval", source], {
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const timer = setTimeout(() => proc.kill(), 10_000);
	const collect = async (stream: ReadableStream<Uint8Array>) => {
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				bytes += value.byteLength;
				if (bytes > 64 * 1024) {
					proc.kill();
					throw new Error("RPC test output cap exceeded");
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		return Buffer.concat(chunks).toString("utf8");
	};
	try {
		const [stdout, stderr, code] = await Promise.all([
			collect(proc.stdout),
			collect(proc.stderr),
			proc.exited,
		]);
		expect(stderr).toBe("");
		expect(code).toBe(0);
		expect(stdout).toContain("bounded RPC assertions passed");
	} finally {
		clearTimeout(timer);
	}
}, 15_000);
