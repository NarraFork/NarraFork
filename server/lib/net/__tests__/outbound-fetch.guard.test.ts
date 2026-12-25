/**
 * outbound-fetch.guard.test.ts — server code must not call the global `fetch` for an
 * external address.
 *
 * Bun's `fetch` knows nothing about the configured outbound proxy: a bare call connects
 * directly whatever the proxy page says. Use one of these instead:
 *   - `proxiedFetch(url, init, override?)` (`net/proxied-fetch.ts`) for an external service;
 *   - `endpointFetch(url, init, override?)` for an address the user typed in, which may be
 *     on the local network;
 *   - `outboundFetch(url, init, { proxyUrl })` when the proxy is already resolved, and as
 *     the `fetch` option of an SDK.
 *
 * `DIRECT` lists the files that use another transport on purpose. The scan is lexical over
 * comment-stripped source: a call to the global `fetch`, `fetch` passed on as a value, or
 * an `undici` import. A floor, not a proof.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../../..");

const DIRECT: Record<string, string> = {
	"server/lib/net/outbound-fetch.ts": "the transport itself",
	"server/lib/web-fetch/http-fetch.ts": "data: URLs, which open no connection",
	"server/lib/startup-status/page.ts": "script that runs in the browser",
	"server/serve.ts": "health check of the instance on this machine",
	"server/lib/reveal-protocol-client.ts": "loopback call to the running server",
	"server/manager/manager-fetch.ts": "the manager's calls to the local server",
	"server/lib/agent/tools/plugin-install.ts": "checks the resolved address before connecting",
	"server/services/skill-link-download.ts": "connects to the exact address it has checked",
};

const EXEMPT =
	/(^|\/)(__tests__|generated)\/|\.test\.tsx?$|[-.]fixture\.ts$|-acceptance\.ts$|^server\/scripts\//;

function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

function closingParen(code: string, open: number): number {
	let depth = 0;
	for (let index = open; index < code.length; index++) {
		if (code[index] === "(") depth++;
		else if (code[index] === ")" && --depth === 0) return index;
	}
	return code.length;
}

function usesOtherTransport(source: string): boolean {
	if (!/fetch|undici/.test(source)) return false;
	const code = stripComments(source);
	if (/from "undici|import\("undici|\bBun\.fetch\b/.test(code)) return true;
	// `fetch` handed on: as a default, an option, an only or last argument.
	if (/(?:\?\?|\|\||[=:]|=>|\breturn)\s*(?:globalThis\.)?fetch\b(?!\s*[(:.=?\w])/.test(code))
		return true;
	if (/[,(]\s*fetch\s*\)/.test(code)) return true;
	for (const match of code.matchAll(/(?:(?<![.\w$])|\bglobalThis\.)fetch\s*\(/g)) {
		const line = code.slice(code.lastIndexOf("\n", match.index) + 1, match.index);
		const after = code.slice(closingParen(code, match.index + match[0].length - 1) + 1);
		// `fetch(request) { … }` and `fetch(url: string): Promise<…>` declare a member.
		if (/^\s*(?:async\s+)?$/.test(line) && /^\s*[{:]/.test(after)) continue;
		return true;
	}
	return false;
}

test("only the listed server files use a transport that ignores the outbound proxy", () => {
	const found = [...new Bun.Glob("server/**/*.{ts,tsx}").scanSync({ cwd: ROOT })]
		.map((file) => file.replaceAll("\\", "/"))
		.filter((file) => !EXEMPT.test(file))
		.filter((file) => usesOtherTransport(readFileSync(join(ROOT, file), "utf8")));
	expect(found.sort()).toEqual(Object.keys(DIRECT).sort());
});

test("the scan tells calls to the global fetch from everything else", () => {
	for (const code of [
		"const r = await fetch(url);",
		"return globalThis.fetch(url, init);",
		"const f = options.fetchImpl ?? fetch;",
		"new Client({ fetch: fetch, retries: 1 });",
		'import { request } from "undici/index.js";',
		"load(url, fetch);",
	])
		expect([code, usesOtherTransport(code)]).toEqual([code, true]);
	for (const code of [
		"// falls back to fetch(url)",
		"await client.channels.fetch(id);",
		"await proxiedFetch(url);",
		"Bun.serve({\n\tport: 0,\n\tasync fetch(request) {\n\t\treturn respond(request);\n\t},\n});",
		"probe({ config, fetch }) {\n\tuse({ fetch, config });\n}",
		"interface Transport {\n\tfetch(url: string): Promise<Response>;\n}",
		"new Client({ fetch: (url, init) => outboundFetch(url, init) });",
	])
		expect([code, usesOtherTransport(code)]).toEqual([code, false]);
});
