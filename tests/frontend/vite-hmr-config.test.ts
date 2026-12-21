import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Plugin, resolveConfig } from "vite";
import viteConfig from "../../frontend/vite.config";

const config = await viteConfig({ command: "serve", mode: "production" });
const server = config.server as {
	port?: number;
	strictPort?: boolean;
	hmr?: { clientPort?: number };
};

describe("Vite HMR reverse-proxy configuration", () => {
	test("uses the configured client port and disables localhost direct fallback", () => {
		expect(server.strictPort).toBe(true);
		expect(server.hmr?.clientPort).toBe(server.port);
	});
});

test("Vite serves public root files but not legacy subtrees through any mount", async () => {
	const sandbox = await mkdtemp(join(tmpdir(), "nf-public-assets-"));
	const root = join(sandbox, "frontend");
	const legacy = join(root, "public", "legacy");
	const assetPlugin = config.plugins?.find(
		(plugin): plugin is Plugin =>
			!!plugin && "name" in plugin && plugin.name === "narrafork-public-root-assets",
	);
	if (!assetPlugin) throw new Error("Missing public root assets plugin");
	let vite: Awaited<ReturnType<typeof createServer>> | undefined;
	try {
		await mkdir(legacy, { recursive: true });
		await writeFile(join(root, "public", "robots.txt"), "root asset");
		await writeFile(join(legacy, "index.html"), "legacy document");
		await writeFile(join(legacy, "bundle.js"), "legacy script");
		vite = await createServer({
			root,
			configFile: false,
			envDir: false,
			publicDir: config.publicDir,
			plugins: [assetPlugin],
			logLevel: "silent",
			optimizeDeps: { noDiscovery: true },
			server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
		});
		const defaults = await resolveConfig({ configFile: false, envDir: false }, "serve");
		for (const rule of defaults.server.fs.deny) expect(vite.config.server.fs.deny).toContain(rule);
		await vite.listen();
		const address = vite.httpServer?.address();
		if (!address || typeof address === "string") throw new Error("Missing Vite address");
		const read = (path: string) =>
			fetch(`http://127.0.0.1:${address.port}${path}`, { signal: AbortSignal.timeout(2000) });
		expect(await (await read("/robots.txt?v=1")).text()).toBe("root asset");
		const raw = `/@fs/${legacy.replaceAll("\\", "/")}`;
		for (const path of [
			"/legacy/index.html",
			"/public/legacy/",
			"/public/legacy/index.html",
			"/public/legacy/bundle.js",
			`${raw}/bundle.js`,
		]) {
			const result = await read(path);
			expect([403, 404], path).toContain(result.status);
			expect(await result.text()).not.toContain("legacy document");
		}
	} finally {
		await vite?.close();
		await rm(sandbox, { recursive: true, force: true });
	}
});

describe("Vite version-check boundary", () => {
	for (const mode of ["development", "production"]) {
		test(`${mode} serve identifies the live frontend even behind a proxy`, async () => {
			const config = await viteConfig({ command: "serve", mode });
			expect(config.define?.__DEV_VITE_PORT__).toBe(JSON.stringify(config.server?.port));
			expect(config.define?.__DEV_VITE_PORT__).not.toBe("undefined");
		});

		test(`${mode} build keeps version checks enabled`, async () => {
			const config = await viteConfig({ command: "build", mode });
			expect(config.define?.__DEV_VITE_PORT__).toBe("undefined");
		});
	}
});
