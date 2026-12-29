import { existsSync, opendirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import {
	collectPostgresMigrationData,
	renderPostgresMigrationData,
} from "../../server/db/run-migrations";
import { buildLicenseManifestFromDisk } from "../../server/lib/licenses/manifest";
import type { HelperDistributionDependencies } from "../../shared/helper-distribution";
import type { LocalizedValue } from "../../shared/i18n-locales";
import type { RemotePeerDistribution } from "../../shared/remote-peer";
import { renderBuiltinPluginModule } from "../generate-builtin-plugins";

// Public assets are flat. Only Vite and its runtime plugins emit nested assets;
// don't re-embed generated trees left in a public directory or an older build.
const BUILT_ASSET_DIRS = new Set(["assets", "plugin-runtime", "shiki"]);
type AssetSource = "public" | "built";

/** Shared by release and local builds; these functions never write into the checkout. */
function collectAssetFiles(directory: string, source: AssetSource): string[] {
	const files: string[] = [];
	const pending = [directory];
	let entries = 0;
	for (let current = pending.pop(); current; current = pending.pop()) {
		const dir = opendirSync(current);
		try {
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (++entries > 20_000) throw new Error("Build asset tree exceeds 20000 entries");
				const path = join(current, entry.name);
				if (entry.isDirectory()) {
					if (current !== directory || (source === "built" && BUILT_ASSET_DIRS.has(entry.name))) {
						pending.push(path);
					}
				} else if (entry.isFile()) files.push(path);
				else throw new Error(`Build assets must be regular files/directories: ${path}`);
			}
		} finally {
			dir.closeSync();
		}
	}
	return files.sort();
}

/** Files for `server/generated/`: modules as text, packed assets as bytes. */
export type BuildMaterials = Map<string, string | Uint8Array>;

/** Packed frontend files live here, under `server/generated/`. */
export const PACKED_FRONTEND_DIRECTORY = "frontend-packed";

/**
 * Map URL paths to embedded files. Files in the built trees (`assets/`, `shiki/`, …) go in as gzip
 * when that saves a tenth or more, so the binary holds a third of their size and browsers get them
 * as they are. Top-level files stay plain: the server reads or rewrites most of them.
 */
function renderEmbeddedAssets(files: ReadonlyMap<string, string>): BuildMaterials {
	const imports: string[] = [];
	const plain: string[] = [];
	const gzip: string[] = [];
	const materials: BuildMaterials = new Map();
	for (const [url, path] of files) {
		const name = `_f${imports.length}`;
		let entries = plain;
		let from = path;
		if (url.lastIndexOf("/") > 0) {
			const content = readFileSync(path);
			const compressed = gzipSync(content, { level: 9 });
			if (compressed.length <= content.length * 0.9) {
				const file = `${PACKED_FRONTEND_DIRECTORY}${url}.gz`;
				materials.set(file, compressed);
				entries = gzip;
				from = `./${file}`;
			}
		}
		imports.push(`import ${name} from ${JSON.stringify(from)} with { type: "file" };`);
		entries.push(`${JSON.stringify(url)}: ${name}`);
	}
	return materials.set(
		"embedded-frontend.ts",
		`${imports.join("\n")}
export const embeddedAssets: Record<string, string> = {${plain.join(",\n")}};
export const embeddedGzipAssets: Record<string, string> = {${gzip.join(",\n")}};
`,
	);
}

export function assetsUnder(directory: string, source: AssetSource): Map<string, string> {
	return new Map(
		collectAssetFiles(directory, source).map((path) => [
			`/${relative(directory, path).replaceAll("\\", "/")}`,
			path,
		]),
	);
}

export interface BuildInfo {
	version: string;
	commit: string;
	platform: string;
	repository: string;
	helperDistribution: HelperDistributionDependencies;
	/** Frozen optional target declaration only; never inferred from NF's application version. */
	remotePeerDistribution?: Readonly<RemotePeerDistribution>;
}

export function renderBuildInfo(info: BuildInfo): string {
	return `export const buildVersion = ${JSON.stringify(info.version)};
export const buildCommit = ${JSON.stringify(info.commit)};
export const buildPlatform = ${JSON.stringify(info.platform)};
export const buildRepository = ${JSON.stringify(info.repository)};
export const buildHelperDistribution = ${JSON.stringify(info.helperDistribution)};
export const buildRemotePeerDistribution = ${JSON.stringify(info.remotePeerDistribution)};
`;
}

function renderSqliteMigrations(root: string): string {
	const directory = join(root, "drizzle");
	const journalPath = join(directory, "meta/_journal.json");
	const journalJson = readFileSync(journalPath, "utf8");
	const journal = JSON.parse(journalJson) as { entries: Array<{ tag: string }> };
	const sql = journal.entries.map(({ tag }) => {
		if (!/^[A-Za-z0-9_-]+$/.test(tag)) throw new Error(`Invalid migration tag: ${tag}`);
		const name = `${tag}.sql`;
		return { name, content: readFileSync(join(directory, name), "utf8") };
	});
	return `export const embeddedMigrationJournalJson = ${JSON.stringify(journalJson)};
export const embeddedMigrationSqlFiles: ReadonlyArray<{ name: string; content: string }> = ${JSON.stringify(sql)};
`;
}

function renderChangelogs(root: string): string {
	const directory = join(root, "changelogs");
	type Entry = { version: string; date: string } & LocalizedValue<string>;
	const entries: Entry[] = [];
	if (existsSync(directory)) {
		for (const name of readdirSync(directory)) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(readFileSync(join(directory, name), "utf8"));
				if (
					typeof parsed.version === "string" &&
					typeof parsed.date === "string" &&
					typeof parsed.en === "string"
				) {
					entries.push(parsed);
				}
			} catch {
				// Preserve release behavior: malformed optional changelogs are omitted.
			}
		}
	}
	entries.sort((a, b) => {
		const pa = a.version.split(".").map(Number);
		const pb = b.version.split(".").map(Number);
		for (let i = 0; i < 3; i++) {
			if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
		}
		return 0;
	});
	return `export const embeddedChangelogs = ${JSON.stringify(entries)} as const;\n`;
}

function renderLicenses(root: string): string {
	const manifest = buildLicenseManifestFromDisk(root);
	const errors = manifest.problems.filter((problem) => problem.severity === "error");
	for (const warning of manifest.problems.filter((problem) => problem.severity === "warn")) {
		console.warn(`license: ${warning.name ?? ""}: ${warning.message}`);
	}
	if (errors.length) {
		throw new Error(
			`License manifest has ${errors.length} blocking problem(s):\n${errors
				.slice(0, 20)
				.map((error) => `${error.name ?? ""}: ${error.message}`)
				.join("\n")}\nFix these or declare the component in licenses/extra/entries.json.`,
		);
	}
	// JSON.parse prevents TypeScript from inferring a huge union for all license texts.
	return `import type { LicenseEntry, LicenseProblem } from "@server/lib/licenses/types";
export const embeddedLicenseEntries: readonly LicenseEntry[] = JSON.parse(${JSON.stringify(JSON.stringify(manifest.entries))});
export const embeddedLicenseTexts: Record<string, string> = JSON.parse(${JSON.stringify(JSON.stringify(manifest.texts))});
export const embeddedLicenseProblems: readonly LicenseProblem[] = JSON.parse(${JSON.stringify(JSON.stringify(manifest.problems))});
export const embeddedLicenseGeneratedAt = ${manifest.generatedAt};
`;
}

/** Paths are relative to server/generated, suitable for disk output or an in-memory plugin. */
export async function collectBuildModules(
	root: string,
	assets: ReadonlyMap<string, string>,
	info: BuildInfo,
): Promise<BuildMaterials> {
	// Account for assets before handing them to Bun, not after reading them into memory.
	let bytes = 0;
	if (assets.size > 20_000) throw new Error("Build assets exceed 20000 files");
	for (const path of assets.values()) {
		const stat = statSync(path);
		bytes += stat.size;
		if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || bytes > 512 * 1024 * 1024) {
			throw new Error(`Build asset budget exceeded: ${path}`);
		}
	}
	return new Map([
		...renderEmbeddedAssets(assets),
		["embedded-migrations-data.ts", renderSqliteMigrations(root)],
		[
			"embedded-postgres-migrations-data.ts",
			renderPostgresMigrationData(collectPostgresMigrationData(join(root, "drizzle-postgres"))),
		],
		["build-info.ts", renderBuildInfo(info)],
		["embedded-changelog.ts", renderChangelogs(root)],
		["embedded-licenses.ts", renderLicenses(root)],
		["embedded-builtin-plugins.ts", await renderBuiltinPluginModule(root)],
		// Builds that can include the local executor replace this (runtime-compiler).
		["embedded-executor.ts", renderEmbeddedExecutor(null)],
	]);
}

/**
 * The executor platform a NarraFork compile target embeds, or null for a target
 * it has no build for. Baseline x64 targets share the amd64 build, which is
 * built for GOAMD64=v1.
 */
export function embeddedExecutorPlatform(
	target: string,
): { goos: "linux" | "darwin" | "windows"; goarch: "amd64" | "arm64" } | null {
	const match = /^bun-(linux|darwin|windows)-(x64|arm64)(?:-baseline)?$/.exec(target);
	if (!match) return null;
	return {
		goos: match[1] as "linux" | "darwin" | "windows",
		goarch: match[2] === "x64" ? "amd64" : "arm64",
	};
}

/** `@server/generated/embedded-executor`: the program file and its identity, or null. */
export function renderEmbeddedExecutor(
	executor: { path: string; sha256: string; goos: string; goarch: string; version: string } | null,
): string {
	if (!executor) return "export const embeddedExecutor = null;\n";
	const { path, ...identity } = executor;
	return `import program from ${JSON.stringify(path)} with { type: "file" };
export const embeddedExecutor = { path: program, ...${JSON.stringify(identity)} };
`;
}
