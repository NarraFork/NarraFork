import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptsGzip, ensureExecutorGzip, executorGzipPath } from "../executor-binary-gzip";

const dir = mkdtempSync(join(tmpdir(), "nf-executor-gzip-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("accepts gzip only when the client offers it and does not refuse it", () => {
	expect(acceptsGzip(undefined)).toBe(false);
	expect(acceptsGzip("")).toBe(false);
	expect(acceptsGzip("identity")).toBe(false);
	expect(acceptsGzip("deflate, gzip")).toBe(true);
	expect(acceptsGzip("GZIP;q=0.5")).toBe(true);
	expect(acceptsGzip("x-gzip")).toBe(true);
	expect(acceptsGzip("gzip;q=0")).toBe(false);
	expect(acceptsGzip("*")).toBe(true);
	expect(acceptsGzip("*;q=0")).toBe(false);
	expect(acceptsGzip("br, zstd")).toBe(false);
});

test("makes the gzip copy once, beside the binary, and reuses it", async () => {
	const binary = join(dir, "narrafork-executor");
	const bytes = new Uint8Array(200_000).map((_, i) => i % 7);
	writeFileSync(binary, bytes);
	const sha = "f".repeat(64);
	const [first, concurrent] = await Promise.all([
		ensureExecutorGzip(binary, sha),
		ensureExecutorGzip(binary, sha),
	]);
	expect(first).toEqual(concurrent);
	expect(first?.path).toBe(executorGzipPath(binary, sha));
	expect(first?.size).toBeLessThan(bytes.byteLength);
	expect(Bun.gunzipSync(readFileSync(first?.path ?? ""))).toEqual(bytes);
	const again = await ensureExecutorGzip(binary, sha);
	expect(again).toEqual(first);
});

test("a binary that cannot be read is served uncompressed", async () => {
	expect(await ensureExecutorGzip(join(dir, "missing"), "e".repeat(64))).toBeNull();
});
