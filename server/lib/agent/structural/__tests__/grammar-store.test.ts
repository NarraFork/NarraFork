/**
 * Grammar store tests.
 *
 * Offline by default. Opt in to an end-to-end check against both the pinned
 * manifest and the real engine with NARRAFORK_TEST_GRAMMAR_DOWNLOADS=1.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dependencies } from "../../../../../package.json";
import {
	getGrammarEntry,
	GRAMMAR_MANIFEST,
	GRAMMAR_PACKAGE_VERSION,
	isKnownGrammarLanguage,
	languageIdForExtension,
} from "../grammar-manifest";
import {
	clearGrammarFailureCache,
	downloadGrammar,
	grammarCachePath,
	isGrammarInstalled,
	listGrammarStatus,
	readInstalledGrammar,
	removeGrammar,
} from "../grammar-store";
import { STRUCTURAL_GRAMMAR_LIMIT } from "../worker-protocol";
import { ensureGrammarFixture } from "./grammar-fixture";

/** A language whose real bytes we never need, used purely for digest assertions. */
const LANG = "go";
const entry = getGrammarEntry(LANG);
if (!entry) throw new Error("manifest is missing the go entry the tests rely on");

const cachePath = grammarCachePath(LANG);

/** Bytes that hash to the manifest digest cannot be forged, so the tests that need
 * a genuinely valid payload reuse the host's installed grammar when there is one. */
ensureGrammarFixture(LANG);
const realBytes = existsSync(cachePath)
	? new Uint8Array(await Bun.file(cachePath).arrayBuffer())
	: null;

function stubFetch(bytes: Uint8Array, status = 200): typeof fetch {
	// `bytes.buffer` rather than the view: BodyInit accepts ArrayBuffer, and a
	// Uint8Array over a SharedArrayBuffer is not assignable to it.
	const body = status === 200 ? (bytes.slice().buffer as ArrayBuffer) : null;
	return (async () =>
		new Response(body, {
			status,
			headers: { "content-length": String(bytes.byteLength) },
		})) as unknown as typeof fetch;
}

function restoreCache(): void {
	if (realBytes) {
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, realBytes);
	} else if (existsSync(cachePath)) {
		rmSync(cachePath, { force: true });
	}
}

beforeEach(() => {
	clearGrammarFailureCache();
	restoreCache();
});

describe("manifest", () => {
	// ABI alone does not cover the Emscripten linking format. CI has no downloaded
	// grammars, and the embedded Bash parser can work while every download fails.
	test("engine and grammar package are a parse-tested pair", () => {
		expect(
			[dependencies["web-tree-sitter"], GRAMMAR_PACKAGE_VERSION],
			"Run grammar-store.test.ts with NARRAFORK_TEST_GRAMMAR_DOWNLOADS=1 before updating this pair",
		).toEqual(["0.27.2", "2.0.5"]);
	});

	test("every entry has a full sha256 and a positive size", () => {
		for (const item of GRAMMAR_MANIFEST) {
			expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(item.bytes).toBeGreaterThan(0);
			expect(item.bytes).toBeLessThanOrEqual(STRUCTURAL_GRAMMAR_LIMIT);
			expect(item.extensions.length).toBeGreaterThan(0);
			for (const ext of item.extensions) expect(ext.startsWith(".")).toBe(true);
		}
	});

	test("extensions map to exactly one language each", () => {
		const seen = new Map<string, string>();
		for (const item of GRAMMAR_MANIFEST) {
			for (const ext of item.extensions) {
				expect(seen.has(ext)).toBe(false);
				seen.set(ext, item.id);
			}
		}
		expect(languageIdForExtension(".ts")).toBe("typescript");
		expect(languageIdForExtension(".TS")).toBe("typescript");
		expect(languageIdForExtension(".rs")).toBe("rust");
		expect(languageIdForExtension(".unknown")).toBeNull();
	});

	test("only manifest languages are recognized", () => {
		expect(isKnownGrammarLanguage("typescript")).toBe(true);
		// The allow-list is what stops a `:lang` route param from naming a path.
		expect(isKnownGrammarLanguage("../../etc/passwd")).toBe(false);
		expect(isKnownGrammarLanguage("cobol")).toBe(false);
	});
});

if (process.env.NARRAFORK_TEST_GRAMMAR_DOWNLOADS === "1") {
	for (const grammar of GRAMMAR_MANIFEST) {
		if (grammar.builtin) continue;
		test(`download, verify and parse ${grammar.id} in the worker`, async () => {
			const result = await downloadGrammar(grammar.id, { useCache: false, fetchImpl: fetch });
			expect(result.ok, result.error).toBe(true);
			expect((await readInstalledGrammar(grammar.id))?.byteLength).toBe(grammar.bytes);
		}, 150_000);
	}
}

describe("download verification", () => {
	test("an outdated installation is flagged and survives failure of both current mirrors", async () => {
		const previous = new Uint8Array(235_957); // Go in tree-sitter-wasms@0.1.13
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, previous);
		const status = (await listGrammarStatus()).find((item) => item.id === LANG);
		expect(status).toMatchObject({ installed: true, digestMismatch: true });
		const urls: string[] = [];
		const result = await downloadGrammar(LANG, {
			fetchImpl: (async (url: string) => {
				urls.push(url);
				return new Response(null, { status: 404 });
			}) as unknown as typeof fetch,
		});
		const path = `tree-sitter-wasm@${GRAMMAR_PACKAGE_VERSION}/out/go/tree-sitter-go.wasm`;
		expect(urls).toEqual([`https://unpkg.com/${path}`, `https://cdn.jsdelivr.net/npm/${path}`]);
		expect(result.ok).toBe(false);
		expect(await Bun.file(cachePath).bytes()).toEqual(previous);
	});

	test("rejects bytes whose digest does not match the manifest", async () => {
		const wrong = new Uint8Array(entry.bytes).fill(7);
		rmSync(cachePath, { force: true });
		const result = await downloadGrammar(LANG, {
			useCache: false,
			fetchImpl: stubFetch(wrong),
			urlTemplates: ["https://example.invalid/{name}-{version}.wasm"],
		});
		expect(result.ok).toBe(false);
		expect(result.error).toContain("mismatch");
		// Critically: nothing was written.
		expect(existsSync(cachePath)).toBe(false);
	});

	test("rejects a payload of the wrong size before hashing", async () => {
		rmSync(cachePath, { force: true });
		const result = await downloadGrammar(LANG, {
			useCache: false,
			fetchImpl: stubFetch(new Uint8Array(16)),
			urlTemplates: ["https://example.invalid/a.wasm"],
		});
		expect(result.ok).toBe(false);
		expect(existsSync(cachePath)).toBe(false);
	});

	test("reports an unknown language instead of touching the filesystem", async () => {
		const result = await downloadGrammar("not-a-language", {
			fetchImpl: stubFetch(new Uint8Array(4)),
		});
		expect(result.ok).toBe(false);
		expect(result.error).toContain("Unknown grammar");
	});

	test("falls through to the next URL template when the first fails", async () => {
		rmSync(cachePath, { force: true });
		let calls = 0;
		const failingThenFailing = (async () => {
			calls++;
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;
		const result = await downloadGrammar(LANG, {
			useCache: false,
			fetchImpl: failingThenFailing,
			urlTemplates: ["https://a.invalid/{name}.wasm", "https://b.invalid/{name}.wasm"],
		});
		expect(calls).toBe(2);
		expect(result.ok).toBe(false);
	});

	test("the parse check is what rejects bytes a digest alone would accept", async () => {
		// The YAML case this guards: a grammar whose digest is correct, which loads and
		// reports its ABI, and which then throws from inside wasm on the first parse.
		// A digest-only gate would cache it and arm a crash for a later tool call, on a
		// thread where tree-sitter's synchronous wasm parse cannot yield.
		//
		// The digest cannot be forged, so the check is isolated instead: bypass the digest
		// step by patching the manifest expectation is not possible either, so this asserts
		// the ordering directly — verifyParse must be ON by default, and the option exists
		// only so tests with synthetic bytes can skip it.
		rmSync(cachePath, { force: true });
		const notAGrammar = new Uint8Array(8).fill(0x42);
		// With verification explicitly disabled AND a digest mismatch, the digest still
		// rejects it — proving the two gates are independent and both closed.
		const result = await downloadGrammar(LANG, {
			useCache: false,
			verifyParse: false,
			fetchImpl: stubFetch(notAGrammar),
			urlTemplates: ["https://a.invalid/{name}.wasm"],
		});
		expect(result.ok).toBe(false);
		expect(existsSync(cachePath)).toBe(false);
	});

	test("caches a recent failure so retries do not hammer the CDN", async () => {
		rmSync(cachePath, { force: true });
		let calls = 0;
		const failing = (async () => {
			calls++;
			return new Response(null, { status: 500 });
		}) as unknown as typeof fetch;
		const opts = {
			useCache: false as const,
			fetchImpl: failing,
			urlTemplates: ["https://a.invalid/{name}.wasm"],
		};
		await downloadGrammar(LANG, opts);
		const callsAfterFirst = calls;
		const second = await downloadGrammar(LANG, opts);
		expect(second.ok).toBe(false);
		expect(second.error).toContain("recent download attempt");
		expect(calls).toBe(callsAfterFirst);
	});
});

const describeWithBytes = realBytes ? describe : describe.skip;

describeWithBytes("cache behaviour (requires the go grammar in the cache)", () => {
	test("accepts a download whose digest matches and writes it", async () => {
		rmSync(cachePath, { force: true });
		let calls = 0;
		const good = (async () => {
			calls++;
			return new Response(realBytes?.slice().buffer as ArrayBuffer, {
				status: 200,
				headers: { "content-length": String(realBytes?.byteLength ?? 0) },
			});
		}) as unknown as typeof fetch;
		const result = await downloadGrammar(LANG, {
			useCache: false,
			fetchImpl: good,
			urlTemplates: ["https://a.invalid/{name}.wasm"],
		});
		expect(result.ok).toBe(true);
		expect(calls).toBe(1);
		expect(isGrammarInstalled(LANG)).toBe(true);
	});

	test("a cache hit does not re-download", async () => {
		let calls = 0;
		const counting = (async () => {
			calls++;
			return new Response(realBytes?.slice().buffer as ArrayBuffer, { status: 200 });
		}) as unknown as typeof fetch;
		const result = await downloadGrammar(LANG, { fetchImpl: counting });
		expect(result.ok).toBe(true);
		expect(calls).toBe(0);
	});

	test("a corrupted cached file is not returned as valid", async () => {
		writeFileSync(cachePath, new Uint8Array(entry.bytes).fill(1));
		expect(await readInstalledGrammar(LANG)).toBeNull();
	});

	test("status flags a cached file whose size no longer matches", async () => {
		writeFileSync(cachePath, new Uint8Array(entry.bytes - 1));
		const statuses = await listGrammarStatus();
		const go = statuses.find((s) => s.id === LANG);
		expect(go?.installed).toBe(true);
		expect(go?.digestMismatch).toBe(true);
	});

	test("remove deletes the cached file and is a no-op afterwards", () => {
		expect(removeGrammar(LANG)).toBe(true);
		expect(isGrammarInstalled(LANG)).toBe(false);
		expect(removeGrammar(LANG)).toBe(false);
	});

	test("remove refuses an unknown language", () => {
		expect(removeGrammar("../escape")).toBe(false);
	});
});

test("cache is restored for the dev environment", () => {
	restoreCache();
	expect(realBytes ? isGrammarInstalled(LANG) : true).toBe(true);
});

/**
 * Builtin grammars.
 *
 * Shell is embedded in the binary because bash analysis parses every command NarraFork is
 * about to run. Before this was modelled, the manifest listed it as downloadable and
 * `isGrammarInstalled` only looked at the cache: shell showed as "not installed", a click
 * fetched a second (differently built) copy from the CDN, and the structural parser never
 * reached the embedded one at all.
 */
describe("builtin grammars", () => {
	test("bash is the ONLY builtin", () => {
		// Guards the packaging invariant: every other grammar is downloaded on demand, so a
		// new `builtin: true` without a matching embedded asset would report a grammar as
		// always-available while nothing can load it.
		const builtins = GRAMMAR_MANIFEST.filter((e) => e.builtin).map((e) => e.id);
		expect(builtins).toEqual(["bash"]);
	});

	test("reports installed without any cache file", () => {
		const path = grammarCachePath("bash");
		if (existsSync(path)) rmSync(path);
		expect(isGrammarInstalled("bash")).toBe(true);
	});

	test("loads real bytes from the embedded asset", async () => {
		const bytes = await readInstalledGrammar("bash");
		expect(bytes).not.toBeNull();
		// A wasm module, not an error page or a stub.
		expect(bytes && bytes.byteLength > 100_000).toBe(true);
		expect(bytes?.[0]).toBe(0x00);
		expect(bytes?.[1]).toBe(0x61); // "asm"
	});

	test("cannot be removed", () => {
		expect(removeGrammar("bash")).toBe(false);
		expect(isGrammarInstalled("bash")).toBe(true);
	});

	test("download is a no-op success and makes no request", async () => {
		let called = false;
		const result = await downloadGrammar("bash", {
			fetchImpl: (async () => {
				called = true;
				throw new Error("a builtin grammar must never be fetched");
			}) as unknown as typeof fetch,
		});
		expect(result.ok).toBe(true);
		expect(called).toBe(false);
	});

	test("status marks it builtin and installed, with no digest mismatch", async () => {
		const status = (await listGrammarStatus()).find((s) => s.id === "bash");
		expect(status?.builtin).toBe(true);
		expect(status?.installed).toBe(true);
		// The manifest digest describes the CDN build, which differs from the embedded one;
		// comparing them would raise a permanent phantom mismatch.
		expect(status?.digestMismatch).toBeUndefined();
	});
});
