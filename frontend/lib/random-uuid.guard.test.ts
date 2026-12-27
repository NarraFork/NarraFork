/**
 * `crypto.randomUUID` exists only in secure contexts, so on a plain-HTTP LAN address a
 * direct call throws "crypto.randomUUID is not a function" and the action never runs.
 * Localhost and HTTPS hide it, and so do Bun tests. Frontend and shared code must call
 * `randomUuid()` from `lib/random-uuid.ts`, or `crypto?.randomUUID?.() ?? <fallback>` where
 * a non-UUID is good enough.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const ALLOWED = new Set([
	"frontend/lib/random-uuid.ts",
	// Script text for the plugin iframe, which cannot import the helper; it checks first.
	"frontend/components/plugins/asset-shell.ts",
]);
const NOT_SHIPPED =
	/\.test\.tsx?$|\.browser-fixture\.tsx?$|(?:^|\/)(?:node_modules|dist|__tests__)\//;

/** Every mention except an optional call; comments are ignored. */
function unsafeUses(source: string): string[] {
	const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
	return code.split("\n").filter((line) => /\brandomUUID\b(?!\s*\?\.\s*\()/.test(line));
}

describe("random IDs work over plain HTTP", () => {
	test("no direct crypto.randomUUID in browser code", () => {
		const offenders: string[] = [];
		let scanned = 0;
		for (const root of ["frontend", "shared"]) {
			for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(join(REPO_ROOT, root))) {
				const path = `${root}/${file.replaceAll("\\", "/")}`;
				if (NOT_SHIPPED.test(path) || ALLOWED.has(path)) continue;
				scanned++;
				for (const line of unsafeUses(readFileSync(join(REPO_ROOT, path), "utf8")))
					offenders.push(`${path}: ${line.trim()}`);
			}
		}
		expect(scanned).toBeGreaterThan(500);
		expect(offenders).toEqual([]);
	});

	test.each([
		"const id = crypto.randomUUID();",
		"const id = globalThis.crypto.randomUUID();",
		"const { randomUUID } = crypto;",
		"rows.map(crypto.randomUUID)",
	])("flags %s", (line) => {
		expect(unsafeUses(line)).toEqual([line]);
	});

	test("accepts an optional call with a fallback, and comments", () => {
		expect(unsafeUses("globalThis.crypto?.randomUUID?.() ?? String(Date.now())")).toEqual([]);
		expect(unsafeUses("// crypto.randomUUID() is missing\n/** crypto.randomUUID */")).toEqual([]);
	});
});
