/**
 * prepare-drawio-assets.test.ts — the extraction pipeline for the embedded draw.io editor.
 *
 * The three failure modes worth a test are all silent in production: a whitelist that
 * matches too little (the editor 404s on a bundle), an archive entry that escapes the
 * target directory (a hostile war writes outside the checkout), and a war whose bytes are
 * not the pinned ones (a different editor ships under the same version). Each is therefore
 * driven through a fixture archive built here, never through the real 48 MB download.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import {
	type AssetWhitelist,
	extractDrawioAssets,
	formatBytes,
	globToRegExp,
	inspectPreparedAssets,
	literalWhitelistPaths,
	matchesWhitelist,
	normalizeArchivePath,
	parsePreparedManifest,
	parseVersionManifest,
	parseWhitelist,
	readZipEntries,
	redactProxyUrl,
	replaceDirectory,
	resolveInside,
	sha256,
	verifyWar,
	zipEntryIsSymbolicLink,
} from "../../scripts/prepare-drawio-assets";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const VERSION_FILE = join(REPO_ROOT, "vendor", "drawio", "version.json");
const WHITELIST_FILE = join(REPO_ROOT, "vendor", "drawio", "files.txt");

// ---------------------------------------------------------------------------
// Fixture ZIP writer (stored + deflate, exactly what the reader supports)
// ---------------------------------------------------------------------------

interface FixtureEntry {
	readonly name: string;
	readonly body: string | Buffer;
	readonly deflate?: boolean;
	/** Unix mode stored in the high half of the external attributes (e.g. 0o120777). */
	readonly unixMode?: number;
}

function buildZip(entries: readonly FixtureEntry[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const raw = Buffer.from(entry.body);
		const data = entry.deflate === false ? raw : deflateRawSync(raw);
		const method = entry.deflate === false ? 0 : 8;
		const checksum = crc32(raw);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(checksum, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0x031e, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(checksum, 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(name.length, 28);
		// `<< 16` overflows into a signed int for ordinary modes; store the unsigned word.
		central.writeUInt32LE(((entry.unixMode ?? 0o100644) << 16) >>> 0 || 0, 38);
		central.writeUInt32LE(offset, 42);

		locals.push(local, name, data);
		centrals.push(central, name);
		offset += local.length + name.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

function withTempDir<T>(run: (directory: string) => T): T {
	const directory = mkdtempSync(join(tmpdir(), "nf-drawio-"));
	try {
		return run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const REPO_WHITELIST = parseWhitelist(readFileSync(WHITELIST_FILE, "utf8"));

// ---------------------------------------------------------------------------
// Whitelist matching
// ---------------------------------------------------------------------------

describe("glob translation", () => {
	test("a single star stays inside one path segment", () => {
		const pattern = globToRegExp("js/*.js");
		expect(pattern.test("js/app.min.js")).toBe(true);
		expect(pattern.test("js/deeper/app.min.js")).toBe(false);
	});

	test("a double star crosses segments and may match none of them", () => {
		const pattern = globToRegExp("styles/**/*.css");
		expect(pattern.test("styles/grapheditor.css")).toBe(true);
		expect(pattern.test("styles/a/b/c.css")).toBe(true);
		expect(pattern.test("mxgraph/css/common.css")).toBe(false);
	});

	test("a question mark matches exactly one character", () => {
		const pattern = globToRegExp("img/icon-?.png");
		expect(pattern.test("img/icon-1.png")).toBe(true);
		expect(pattern.test("img/icon-12.png")).toBe(false);
	});

	test("regex metacharacters in a pattern are literal", () => {
		expect(globToRegExp("shapes-14-6-5.min.js").test("shapes-14-6-5.min.js")).toBe(true);
		expect(globToRegExp("a+b.js").test("aab.js")).toBe(false);
	});
});

describe("whitelist parsing", () => {
	test("comments and blank lines are ignored, exclusions are collected apart", () => {
		const whitelist = parseWhitelist(
			["# a comment", "", "  index.html  ", "!img/lib/**", "js/app.min.js"].join("\n"),
		);
		expect(whitelist.include).toEqual(["index.html", "js/app.min.js"]);
		expect(whitelist.exclude).toEqual(["img/lib/**"]);
	});

	test("unsafe patterns are refused outright", () => {
		expect(() => parseWhitelist("../evil.txt")).toThrow(/unsafe pattern/);
		expect(() => parseWhitelist("/etc/passwd")).toThrow(/unsafe pattern/);
		expect(() => parseWhitelist("js\\app.min.js")).toThrow(/unsafe pattern/);
		expect(() => parseWhitelist("# only comments")).toThrow(/no include patterns/);
	});

	test("an exclusion wins over an inclusion regardless of order", () => {
		const whitelist = parseWhitelist(["img/lib/**", "img/**", "!img/lib/**"].join("\n"));
		expect(matchesWhitelist(whitelist, "img/logo.png")).toBe(true);
		expect(matchesWhitelist(whitelist, "img/lib/aws/s3.svg")).toBe(false);
	});
});

describe("the repository whitelist covers the editor load chain", () => {
	test("every file the production load chain requests is selected", () => {
		// index.html -> bootstrap.js -> PreConfig.js -> app.min.js -> PostConfig.js, plus the
		// three bundles app.min.js loads itself and the styles/mxGraph chrome it references.
		for (const path of [
			"index.html",
			"favicon.ico",
			"js/bootstrap.js",
			"js/main.js",
			"js/PreConfig.js",
			"js/PostConfig.js",
			"js/app.min.js",
			"js/extensions.min.js",
			"js/stencils.min.js",
			"js/shapes-14-6-5.min.js",
			"styles/grapheditor.css",
			"styles/high-contrast.css",
			"styles/default.xml",
			"styles/fonts/ArchitectsDaughter-Regular.ttf",
			"mxgraph/css/common.css",
			"mxgraph/images/warning.png",
			"images/1x1.png",
			"images/drawlogo128.png",
			"images/manifest.json",
			"resources/dia.txt",
			"resources/dia_zh.txt",
			"resources/dia_zh-tw.txt",
			"img/LICENSE",
			"shapes/LICENSE",
			"stencils/LICENSE",
		]) {
			expect(matchesWhitelist(REPO_WHITELIST, path), `${path} must be extracted`).toBe(true);
		}
	});

	test("the deliberately excluded trees and bundles stay out", () => {
		for (const path of [
			"templates/LICENSE",
			"templates/aws.js",
			"img/lib/aws3d/s3.svg",
			"img/clipart/Gear_128x128.png",
			"math4/es5/tex-mml-chtml.js",
			"js/libavoid-js/avoid.js",
			"js/viewer.min.js",
			"js/viewer-static.min.js",
			"mxgraph/src/js/mxClient.js",
			"js/api.js",
			"js/plantuml/drawio-plantuml.min.js",
			"resources/dia_de.txt",
			"resources/CONTRIBUTING.md",
			"WEB-INF/web.xml",
			"service-worker.js",
			"export3.html",
		]) {
			expect(matchesWhitelist(REPO_WHITELIST, path), `${path} must not be extracted`).toBe(false);
		}
	});

	test("literal entries name the files an extraction must always contain", () => {
		const literals = literalWhitelistPaths(REPO_WHITELIST);
		expect(literals).toContain("index.html");
		expect(literals).toContain("js/app.min.js");
		expect(literals.some((path) => path.includes("*"))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Archive safety
// ---------------------------------------------------------------------------

describe("archive entry paths", () => {
	test("ordinary names normalize to themselves", () => {
		expect(normalizeArchivePath("js/app.min.js")).toBe("js/app.min.js");
		expect(normalizeArchivePath("./js/./app.min.js")).toBe("js/app.min.js");
	});

	test("traversal, absolute and backslash names are rejected", () => {
		for (const name of [
			"../../evil.txt",
			"js/../../evil.txt",
			"a/../../b",
			"/etc/passwd",
			"C:/Windows/system32/x.dll",
			"js\\app.min.js",
			"a\0b",
			"../",
		]) {
			expect(normalizeArchivePath(name), `${name} must be rejected`).toBeNull();
		}
	});

	test("a resolved path can never leave the target directory", () => {
		const base = join(tmpdir(), "nf-drawio-sandbox");
		expect(resolveInside(base, "js/app.min.js")).toBe(join(base, "js", "app.min.js"));
		expect(() => resolveInside(base, "../evil.txt")).toThrow();
	});

	test("a directory traversal entry aborts the whole extraction", () => {
		withTempDir((directory) => {
			const war = buildZip([
				{ name: "index.html", body: "<html></html>" },
				{ name: "../../evil.txt", body: "pwned" },
			]);
			expect(() =>
				extractDrawioAssets({
					buffer: war,
					whitelist: { include: ["**"], exclude: [] },
					destination: join(directory, "out"),
				}),
			).toThrow(/refusing unsafe archive entry/);
			expect(existsSync(join(directory, "evil.txt"))).toBe(false);
		});
	});

	test("a symlink entry aborts the whole extraction", () => {
		withTempDir((directory) => {
			const war = buildZip([{ name: "js/app.min.js", body: "app", unixMode: 0o120777 }]);
			const entries = readZipEntries(war);
			expect(zipEntryIsSymbolicLink(entries[0])).toBe(true);
			expect(() =>
				extractDrawioAssets({
					buffer: war,
					whitelist: { include: ["**"], exclude: [] },
					destination: join(directory, "out"),
				}),
			).toThrow(/symbolic link/);
		});
	});

	test("unsupported compression methods are refused", () => {
		withTempDir((directory) => {
			const war = buildZip([{ name: "index.html", body: "body" }]);
			const directoryOffset = war.readUInt32LE(war.length - 22 + 16);
			// Patch the method field of the local header (offset 8) and of the central
			// directory record (offset 10 within the record) to bzip2 (12).
			const patched = Buffer.from(war);
			patched.writeUInt16LE(12, 8);
			patched.writeUInt16LE(12, directoryOffset + 10);
			expect(() =>
				extractDrawioAssets({
					buffer: patched,
					whitelist: { include: ["**"], exclude: [] },
					destination: join(directory, "out"),
				}),
			).toThrow(/unsupported ZIP compression method/);
		});
	});
});

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

describe("extraction", () => {
	test("stored and deflated entries are both written, skipped ones are counted", () => {
		withTempDir((directory) => {
			const war = buildZip([
				{ name: "index.html", body: "<html>draw.io</html>" },
				{ name: "js/app.min.js", body: "app-bundle", deflate: false },
				{ name: "img/lib/aws/s3.svg", body: "<svg/>" },
				{ name: "templates/aws.js", body: "template" },
			]);
			const destination = join(directory, "out");
			const result = extractDrawioAssets({
				buffer: war,
				whitelist: REPO_WHITELIST,
				destination,
			});
			expect(result.files.map((file) => file.path)).toEqual(["index.html", "js/app.min.js"]);
			expect(result.skippedEntries).toBe(2);
			expect(readFileSync(join(destination, "index.html"), "utf8")).toBe("<html>draw.io</html>");
			expect(readFileSync(join(destination, "js", "app.min.js"), "utf8")).toBe("app-bundle");
			expect(existsSync(join(destination, "img"))).toBe(false);
			expect(result.totalBytes).toBe(readFileSync(join(destination, "index.html")).length + 10);
		});
	});

	test("replacement is atomic and leaves no staging or backup behind", () => {
		withTempDir((directory) => {
			const target = join(directory, "drawio");
			mkdirSync(target, { recursive: true });
			writeFileSync(join(target, "stale.txt"), "old");
			const staging = join(directory, "staging");
			mkdirSync(staging, { recursive: true });
			writeFileSync(join(staging, "index.html"), "new");
			replaceDirectory(staging, target);
			expect(existsSync(join(target, "index.html"))).toBe(true);
			expect(existsSync(join(target, "stale.txt"))).toBe(false);
			expect(existsSync(staging)).toBe(false);
		});
	});
});

// ---------------------------------------------------------------------------
// War verification
// ---------------------------------------------------------------------------

describe("pinned war verification", () => {
	const version = parseVersionManifest(
		JSON.parse(readFileSync(VERSION_FILE, "utf8")) as Record<string, unknown>,
	);

	test("the manifest itself is well formed", () => {
		expect(version.version).toBe("v32.0.2");
		expect(version.url).toContain(version.version);
		expect(version.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(version.bytes).toBeGreaterThan(40_000_000);
	});

	test("a war whose content differs from the pin is refused", () => {
		withTempDir((directory) => {
			const fakeWar = join(directory, "draw.war");
			writeFileSync(fakeWar, "this is not the draw.io war");
			const buffer = readFileSync(fakeWar);
			expect(() => verifyWar(version, buffer)).toThrow(/war size mismatch/);
		});
	});

	test("a correctly sized war with the wrong bytes is refused on the digest", () => {
		const war = Buffer.alloc(version.bytes, 0x61);
		expect(() => verifyWar(version, war)).toThrow(/war sha256 mismatch/);
	});

	test("the digest helper matches node:crypto", () => {
		const probe = Buffer.from("drawio");
		expect(sha256(probe)).toBe(createHash("sha256").update(probe).digest("hex"));
	});
});

// ---------------------------------------------------------------------------
// --check / idempotency
// ---------------------------------------------------------------------------

describe("prepared tree inspection", () => {
	const version = parseVersionManifest(
		JSON.parse(readFileSync(VERSION_FILE, "utf8")) as Record<string, unknown>,
	);

	/** Writes a prepared tree with the given files and a matching VERSION.json. */
	function writePrepared(
		directory: string,
		files: Record<string, string>,
		override?: Record<string, unknown>,
	): void {
		mkdirSync(directory, { recursive: true });
		const listed = Object.entries(files).map(([path, body]) => {
			const absolute = join(directory, path);
			mkdirSync(join(absolute, ".."), { recursive: true });
			writeFileSync(absolute, body);
			return { path, bytes: Buffer.byteLength(body) };
		});
		writeFileSync(
			join(directory, "VERSION.json"),
			JSON.stringify({
				version: version.version,
				source: version.url,
				warSha256: version.sha256,
				extractedAt: new Date().toISOString(),
				fileCount: listed.length,
				totalBytes: listed.reduce((sum, file) => sum + file.bytes, 0),
				files: listed,
				...override,
			}),
		);
	}

	test("a complete tree reports no problem (the idempotent path)", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>", "js/app.min.js": "app" });
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.problems).toEqual([]);
			expect(inspection.ok).toBe(true);
		});
	});

	test("a missing VERSION.json is reported, not treated as ready", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>" });
			rmSync(join(directory, "VERSION.json"));
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.ok).toBe(false);
			expect(inspection.problems.join("\n")).toMatch(/VERSION\.json is missing/);
		});
	});

	test("a missing file is listed by name", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>", "js/app.min.js": "app" });
			rmSync(join(directory, "js", "app.min.js"));
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.ok).toBe(false);
			expect(inspection.problems).toContain("missing file: js/app.min.js");
		});
	});

	test("a truncated file is caught by size rather than trusted", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>", "js/app.min.js": "app-bundle" });
			truncateSync(join(directory, "js", "app.min.js"), 3);
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.problems.join("\n")).toMatch(/wrong size: js\/app\.min\.js/);
		});
	});

	test("a stale version is reported so the tree is re-extracted", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>" }, { version: "v31.9.9" });
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.ok).toBe(false);
			expect(inspection.problems.join("\n")).toMatch(/pins v31\.9\.9/);
		});
	});

	test("a whitelist entry absent from the recorded tree is reported", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>" });
			const inspection = inspectPreparedAssets({
				targetDir: directory,
				version,
				whitelist: REPO_WHITELIST,
			});
			expect(inspection.problems.join("\n")).toMatch(
				/whitelist entry not recorded in VERSION\.json: js\/app\.min\.js/,
			);
		});
	});

	test("a recorded path that escapes the tree is refused", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "index.html": "<html/>" });
			const manifest = parsePreparedManifest(
				JSON.parse(readFileSync(join(directory, "VERSION.json"), "utf8")),
			);
			const poisoned = {
				...manifest,
				files: [...manifest.files, { path: "../evil.txt", bytes: 1 }],
				fileCount: manifest.files.length + 1,
				totalBytes: manifest.totalBytes + 1,
			};
			writeFileSync(join(directory, "VERSION.json"), JSON.stringify(poisoned));
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.problems.join("\n")).toMatch(/unsafe path/);
		});
	});

	test("an unrecorded index.html is reported even when every other file is present", () => {
		withTempDir((directory) => {
			writePrepared(directory, { "js/app.min.js": "app" });
			const inspection = inspectPreparedAssets({ targetDir: directory, version });
			expect(inspection.problems.join("\n")).toMatch(
				/required editor entry point index\.html is not part of the extraction/,
			);
		});
	});
});

// ---------------------------------------------------------------------------
// Manifest parsing and formatting
// ---------------------------------------------------------------------------

describe("manifests", () => {
	test("an incomplete version manifest names the missing field", () => {
		expect(() => parseVersionManifest({ version: "v32.0.2" })).toThrow(/url/);
		expect(() => parseVersionManifest({ version: "32.0", url: "https://x" })).toThrow(/version/);
		expect(() =>
			parseVersionManifest({ version: "v32.0.2", url: "https://x", sha256: "abc", bytes: 1 }),
		).toThrow(/sha256/);
	});

	test("byte counts are printed at a readable scale", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(26_867_702)).toBe("26 MB");
		expect(formatBytes(2048)).toBe("2.0 KB");
	});

	test("a version mismatch in the manifest is not silently coerced", () => {
		expect(() => parsePreparedManifest({ version: 32 })).toThrow(/missing "version"/);
		expect(() => parsePreparedManifest({ version: "v1" })).toThrow(/missing "source"/);
	});

	test("inspection of an absent directory reports the missing manifest", () => {
		const inspection = inspectPreparedAssets({
			targetDir: join(tmpdir(), "nf-drawio-does-not-exist"),
			version: { version: "v32.0.2", url: "https://x", sha256: "0".repeat(64), bytes: 1 },
		});
		expect(inspection.ok).toBe(false);
		expect(inspection.problems.length).toBeGreaterThan(0);
	});
});

describe("exclusion list", () => {
	test("an empty exclude list is valid and equivalent to includes only", () => {
		const whitelist: AssetWhitelist = { include: ["js/*.js"], exclude: [] };
		expect(matchesWhitelist(whitelist, "js/app.min.js")).toBe(true);
		expect(matchesWhitelist(whitelist, "js/app.min.css")).toBe(false);
	});
});

describe("proxy URL redaction", () => {
	test("strips embedded userinfo credentials from proxy URLs", () => {
		expect(redactProxyUrl("http://alice:s3cr3t@proxy.internal:8080")).toBe(
			"http://proxy.internal:8080",
		);
		expect(redactProxyUrl("https://token@proxy.internal:3128/")).toBe(
			"https://proxy.internal:3128",
		);
		expect(redactProxyUrl("http://proxy.internal:8080")).toBe("http://proxy.internal:8080");
		expect(redactProxyUrl("user:pass@proxy.internal:8080")).toBe("[redacted]@proxy.internal:8080");
	});
});
