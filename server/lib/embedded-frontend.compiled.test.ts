import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	type BuildInfo,
	collectBuildModules,
	PACKED_FRONTEND_DIRECTORY,
} from "../../scripts/lib/build-materials";
import { compileRuntimeBundle } from "../../scripts/lib/runtime-compiler";
import { createHelperDistributionDependencies } from "../../shared/helper-distribution";
import { testEnvironment } from "../../tests/preload";
import { safeSpawn } from "./spawn";

const root = resolve(import.meta.dir, "../..");

test("packed frontend files reach gzip clients as they are and everyone else unpacked", async () => {
	const temp = await mkdtemp(join(testEnvironment.isolatedHome, "packed-frontend-"));
	try {
		const script = `export const text = "${"packed ".repeat(20_000)}";`;
		const noise = crypto.getRandomValues(new Uint8Array(4096));
		const files = {
			"/index.html": "<html></html>".repeat(100),
			"/manifest.webmanifest": JSON.stringify({ name: "n".repeat(1000) }),
			"/assets/app.js": script,
			"/plugin-runtime/vendor.js": script,
			"/plugin-runtime/vendor.css": "a{color:red}".repeat(100),
			"/assets/noise.bin": noise,
		};
		const assets = new Map<string, string>();
		for (const [url, content] of Object.entries(files)) {
			const path = join(temp, "dist", url);
			await mkdir(resolve(path, ".."), { recursive: true });
			await writeFile(path, content);
			assets.set(url, path);
		}
		const info: BuildInfo = {
			version: "0.0.0",
			commit: "fixture",
			platform: "fixture",
			repository: "fixture/repository",
			helperDistribution: createHelperDistributionDependencies(),
		};
		const modules = await collectBuildModules(root, assets, info);
		// Top-level files and files that gzip cannot shrink stay plain.
		const packed = [...modules].filter(([, content]) => typeof content !== "string");
		expect(packed.map(([name]) => name).sort()).toEqual([
			`${PACKED_FRONTEND_DIRECTORY}/assets/app.js.gz`,
			`${PACKED_FRONTEND_DIRECTORY}/plugin-runtime/vendor.css.gz`,
			`${PACKED_FRONTEND_DIRECTORY}/plugin-runtime/vendor.js.gz`,
		]);

		const entry = join(temp, "probe.ts");
		await writeFile(
			entry,
			`import { embeddedAssetResponse, loadEmbeddedFrontend } from ${JSON.stringify(join(root, "server/lib/embedded-frontend.ts"))};
import { readInspectionRuntime } from ${JSON.stringify(join(root, "server/services/gen-ui/inspection-runtime.ts"))};
const assets = await loadEmbeddedFrontend();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
	const asset = assets.get(new URL(request.url).pathname);
	if (!asset) return new Response("missing", { status: 404 });
	return embeddedAssetResponse(asset, request.headers.get("accept-encoding") ?? undefined, { "Content-Type": "text/plain" });
} });
const results = [];
for (const url of assets.keys()) for (const encoding of ["gzip, br", "identity", "gzip;q=0", "*;q=1, gzip;q=0", "gzip;q=0, *;q=1", "*"]) {
	const response = await fetch(new URL(url, server.url), { headers: { "Accept-Encoding": encoding }, decompress: false });
	const body = new Uint8Array(await response.arrayBuffer());
	const gzip = response.headers.get("content-encoding") === "gzip";
	results.push({ url, encoding, gzip, vary: response.headers.get("vary"), status: response.status,
		sha: Bun.CryptoHasher.hash("sha256", gzip ? Bun.gunzipSync(body) : body, "hex") });
}
await server.stop(true);
const { runtimeJs, runtimeCss } = await readInspectionRuntime(new AbortController().signal);
console.log(JSON.stringify({ results, js: Bun.CryptoHasher.hash("sha256", runtimeJs, "hex"), css: runtimeCss.length }));`,
		);
		const binary = join(temp, process.platform === "win32" ? "probe.exe" : "probe");
		await compileRuntimeBundle({
			root,
			entrypoints: [entry],
			outfile: binary,
			buildId: "packed-frontend",
			repository: "fixture/repository",
			modules,
		});
		// Everything served must come from the binary.
		await rm(join(temp, "dist"), { recursive: true });
		const run = await safeSpawn({
			cmd: [binary],
			cwd: temp,
			env: {
				...process.env,
				NARRAFORK_HOME: join(temp, "home"),
				NO_PROXY: "127.0.0.1",
				no_proxy: "127.0.0.1",
			},
			timeout: 20_000,
			maxOutputBytes: 64 * 1024,
		});
		expect(run.exitCode, run.stderr).toBe(0);
		const output = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "") as {
			results: Array<{ url: keyof typeof files; encoding: string; gzip: boolean; vary: string }>;
		};
		const sha256 = (content: string | Uint8Array) =>
			Bun.CryptoHasher.hash("sha256", content, "hex");
		const isPacked = (url: string) => modules.has(`${PACKED_FRONTEND_DIRECTORY}${url}.gz`);
		expect(output).toEqual({
			results: output.results.map(({ url, encoding }) => ({
				url,
				encoding,
				gzip: isPacked(url) && (encoding === "gzip, br" || encoding === "*"),
				vary: isPacked(url) ? "Accept-Encoding" : null,
				status: 200,
				sha: sha256(files[url]),
			})),
			js: sha256(script),
			css: files["/plugin-runtime/vendor.css"].length,
		} as unknown as typeof output);
		expect(output.results).toHaveLength(assets.size * 6);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}, 60_000);
