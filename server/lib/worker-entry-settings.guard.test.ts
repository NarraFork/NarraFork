import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { COMPILED_WORKER_ENTRIES } from "./compiled-worker";

/**
 * No worker entry may load `server/lib/settings/index.ts`, statically or through a dynamic import.
 *
 * Evaluating the settings module is not a cheap read. In whatever thread runs it, it creates the
 * data directory, reads settings.json and runs its migrations (which can write the file back),
 * builds the provider key store and binds the model catalog, and on the main thread starts the
 * hourly catalog download. Worker entries that reached it took 120-145 ms and ~22 MB to start
 * instead of a few ms, and each one held a second, private copy of the settings that the server
 * never updates. Workers get the few values they need from the parent (job payload or
 * `workerData`), e.g. `diskSafety` for disk-space guards.
 *
 * `Bun.build` follows dynamic `import()` as well as static imports, so a lazy import inside a
 * worker counts too. Packages are left external: only our own modules matter here.
 */

const ROOT = join(import.meta.dir, "../..");
const SETTINGS_MODULE = "server/lib/settings/index.ts";

function modulePath(path: string): string {
	return relative(ROOT, resolve(ROOT, path)).split(sep).join("/");
}

async function moduleGraph(entry: string): Promise<Bun.BuildMetafile> {
	const build = await Bun.build({
		entrypoints: [entry],
		target: "bun",
		metafile: true,
		packages: "external",
		plugins: [
			{
				// Some modules import package files by relative path into node_modules.
				name: "external-node-modules",
				setup(builder) {
					builder.onResolve({ filter: /(^|[\\/])node_modules[\\/]/ }, (args) => ({
						path: args.path,
						external: true,
					}));
				},
			},
		],
	});
	expect(build.success).toBe(true);
	if (!build.metafile) throw new Error(`No dependency graph for ${entry}`);
	return build.metafile;
}

/** The shortest import chain from `entry` to `target`, so a failure names the culprit. */
function importChain(meta: Bun.BuildMetafile, entry: string, target: string): string[] | null {
	const edges = new Map<string, string[]>();
	for (const [from, input] of Object.entries(meta.inputs)) {
		const targets = input.imports.map((edge) => modulePath(edge.path));
		edges.set(modulePath(from), targets);
	}
	const start = modulePath(entry);
	const previous = new Map<string, string | null>([[start, null]]);
	const queue = [start];
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		if (next === target) {
			const chain: string[] = [];
			for (let at: string | null = next; at !== null; at = previous.get(at) ?? null) chain.push(at);
			return chain.reverse();
		}
		for (const to of edges.get(next) ?? []) {
			if (previous.has(to)) continue;
			previous.set(to, next);
			queue.push(to);
		}
	}
	return null;
}

async function settingsChain(entry: string): Promise<string[] | null> {
	return importChain(await moduleGraph(entry), entry, SETTINGS_MODULE);
}

async function expectNoSettings(entry: string): Promise<void> {
	expect(await settingsChain(entry)).toBeNull();
}

describe("worker entries stay out of the settings module", () => {
	for (const entry of COMPILED_WORKER_ENTRIES) {
		test(entry, () => expectNoSettings(join(ROOT, "server", entry)), 60_000);
	}

	test("the guard sees settings reached through a module and through a dynamic import", async () => {
		mkdirSync(join(ROOT, ".narrafork"), { recursive: true });
		const fixture = mkdtempSync(join(ROOT, ".narrafork/worker-settings-guard-"));
		try {
			const settings = JSON.stringify(join(ROOT, SETTINGS_MODULE));
			const middle = join(fixture, "middle.ts");
			writeFileSync(middle, `export const load = () => import(${settings});\n`);
			const entry = join(fixture, "entry.ts");
			writeFileSync(entry, `import { load } from "./middle";\nconsole.log(load);\n`);
			expect(await settingsChain(entry)).toEqual([
				modulePath(entry),
				modulePath(middle),
				SETTINGS_MODULE,
			]);
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	}, 60_000);
});
