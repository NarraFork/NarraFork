/**
 * prepare-drawio-assets.ts — extract the embedded draw.io editor from its pinned war.
 *
 * The editor is served from the frontend bundle (`frontend/public/drawio` → Vite →
 * `dist/frontend/drawio` → embedded assets), so the ~48 MB war never enters git or
 * `node_modules`. This script downloads (or reuses) the war listed in
 * `vendor/drawio/version.json`, verifies its SHA-256, and extracts only the entries that
 * match `vendor/drawio/files.txt`.
 *
 * Usage:
 *   bun run prepare:drawio                     # download (if needed) and extract
 *   bun scripts/prepare-drawio-assets.ts --check   # verify without downloading
 *   NF_DRAWIO_WAR=/path/to/draw.war bun run prepare:drawio   # extract a local copy
 *
 * Environment:
 *   NF_DRAWIO_WAR              local war file; still verified against the pinned SHA-256
 *   HTTPS_PROXY / HTTP_PROXY   used by the download (Bun's fetch and the curl fallback)
 *   NF_DRAWIO_ROOT             repository root override (tests)
 *   NF_DRAWIO_TARGET           asset directory override (tests)
 *   NF_DRAWIO_VERSION_FILE     version manifest override (tests)
 *   NF_DRAWIO_WHITELIST_FILE   whitelist override (tests)
 *
 * The war is read with the minimal ZIP reader below (stored + deflate only): a build-time
 * input downloaded once and cached does not justify another dependency.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Pinned version manifest
// ---------------------------------------------------------------------------

export interface DrawioVersion {
	readonly version: string;
	readonly url: string;
	readonly sha256: string;
	readonly bytes: number;
}

/** Parses `vendor/drawio/version.json`; every field is required for a reproducible build. */
export function parseVersionManifest(raw: unknown): DrawioVersion {
	if (typeof raw !== "object" || raw === null) throw new Error("version.json must be an object");
	const record = raw as Record<string, unknown>;
	const version = record.version;
	const url = record.url;
	const sha256 = record.sha256;
	const bytes = record.bytes;
	if (typeof version !== "string" || !/^v?\d+\.\d+\.\d+$/.test(version)) {
		throw new Error('version.json: "version" must look like v32.0.2');
	}
	if (typeof url !== "string" || !/^https:\/\//.test(url)) {
		throw new Error('version.json: "url" must be an https URL');
	}
	if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
		throw new Error('version.json: "sha256" must be 64 lowercase hex characters');
	}
	if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) {
		throw new Error('version.json: "bytes" must be a positive integer');
	}
	return { version, url, sha256, bytes };
}

// ---------------------------------------------------------------------------
// Whitelist
// ---------------------------------------------------------------------------

export interface AssetWhitelist {
	/** Patterns whose matches are extracted. */
	readonly include: readonly string[];
	/** Patterns whose matches are refused even when an include pattern matches. */
	readonly exclude: readonly string[];
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Translates one glob to an anchored RegExp: `*` and `?` stay inside one path segment,
 * `**` crosses segments (and `**​/` may match zero of them).
 */
export function globToRegExp(pattern: string): RegExp {
	let source = "^";
	for (let index = 0; index < pattern.length; index += 1) {
		const character = pattern[index];
		if (character === "*") {
			if (pattern[index + 1] === "*") {
				index += 1;
				if (pattern[index + 1] === "/") {
					index += 1;
					source += "(?:.*/)?";
				} else {
					source += ".*";
				}
			} else {
				source += "[^/]*";
			}
			continue;
		}
		if (character === "?") {
			source += "[^/]";
			continue;
		}
		source += escapeRegExp(character);
	}
	return new RegExp(`${source}$`);
}

/**
 * Parses `vendor/drawio/files.txt`: one glob per line, `#` comments, `!` marks an
 * exclusion. Exclusions always win, so their position in the file does not matter.
 */
export function parseWhitelist(text: string): AssetWhitelist {
	const include: string[] = [];
	const exclude: string[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const negated = line.startsWith("!");
		const pattern = (negated ? line.slice(1) : line).trim();
		if (pattern === "") throw new Error(`files.txt: empty pattern in line "${rawLine}"`);
		if (pattern.startsWith("/") || pattern.includes("\\") || pattern.split("/").includes("..")) {
			throw new Error(`files.txt: refusing unsafe pattern "${pattern}"`);
		}
		(negated ? exclude : include).push(pattern);
	}
	if (include.length === 0) throw new Error("files.txt: no include patterns");
	return { include, exclude };
}

/** True when `path` (relative to the war root) belongs to the extracted subset. */
export function matchesWhitelist(whitelist: AssetWhitelist, path: string): boolean {
	const included = whitelist.include.some((pattern) => globToRegExp(pattern).test(path));
	if (!included) return false;
	return !whitelist.exclude.some((pattern) => globToRegExp(pattern).test(path));
}

/** Literal (wildcard-free) include entries: the files a prepared tree must always contain. */
export function literalWhitelistPaths(whitelist: AssetWhitelist): string[] {
	return whitelist.include.filter((pattern) => !/[*?]/.test(pattern));
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader (stored + deflate)
// ---------------------------------------------------------------------------

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMBOLIC_LINK = 0o120000;
const UNIX_DIRECTORY = 0o040000;

export interface ZipEntry {
	readonly name: string;
	readonly method: number;
	readonly compressedSize: number;
	readonly uncompressedSize: number;
	readonly localHeaderOffset: number;
	readonly externalAttributes: number;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
	const lowest = Math.max(0, buffer.length - 0xffff - 22);
	for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
		if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) return offset;
	}
	throw new Error("not a ZIP archive (end-of-central-directory record not found)");
}

/** Reads the central directory. ZIP64 archives are rejected rather than half-supported. */
export function readZipEntries(buffer: Buffer): ZipEntry[] {
	if (buffer.length < 22) throw new Error("not a ZIP archive (file is too small)");
	const eocd = findEndOfCentralDirectory(buffer);
	const entryCount = buffer.readUInt16LE(eocd + 10);
	const directorySize = buffer.readUInt32LE(eocd + 12);
	const directoryOffset = buffer.readUInt32LE(eocd + 16);
	if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
		throw new Error("ZIP64 archives are not supported; the pinned war is a plain ZIP");
	}
	if (directoryOffset + directorySize > buffer.length) {
		throw new Error("corrupt ZIP archive (central directory runs past the end of the file)");
	}
	const entries: ZipEntry[] = [];
	let cursor = directoryOffset;
	for (let index = 0; index < entryCount; index += 1) {
		if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_HEADER) {
			throw new Error(`corrupt ZIP archive (central directory entry ${index} is malformed)`);
		}
		const flags = buffer.readUInt16LE(cursor + 8);
		const method = buffer.readUInt16LE(cursor + 10);
		const compressedSize = buffer.readUInt32LE(cursor + 20);
		const uncompressedSize = buffer.readUInt32LE(cursor + 24);
		const nameLength = buffer.readUInt16LE(cursor + 28);
		const extraLength = buffer.readUInt16LE(cursor + 30);
		const commentLength = buffer.readUInt16LE(cursor + 32);
		const externalAttributes = buffer.readUInt32LE(cursor + 38);
		const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
		const nameStart = cursor + 46;
		const nameEnd = nameStart + nameLength;
		if (nameEnd > buffer.length) {
			throw new Error(`corrupt ZIP archive (entry ${index} has a truncated name)`);
		}
		// The war is ASCII-only; UTF-8 is byte-identical to CP437 there and is what the
		// archive would declare anyway when bit 11 is set.
		const name = buffer.toString("utf8", nameStart, nameEnd);
		if (flags & 0x01) throw new Error(`encrypted ZIP entry is not supported: ${name}`);
		entries.push({
			name,
			method,
			compressedSize,
			uncompressedSize,
			localHeaderOffset,
			externalAttributes,
		});
		cursor = nameEnd + extraLength + commentLength;
	}
	return entries;
}

/** Directory entries end with `/`; archives may also flag them through the Unix mode. */
export function zipEntryIsDirectory(entry: ZipEntry): boolean {
	if (entry.name.endsWith("/")) return true;
	const mode = (entry.externalAttributes >>> 16) & UNIX_FILE_TYPE_MASK;
	return mode === UNIX_DIRECTORY;
}

/** Refuses symlink entries: extraction must never create a link out of the target tree. */
export function zipEntryIsSymbolicLink(entry: ZipEntry): boolean {
	const mode = (entry.externalAttributes >>> 16) & UNIX_FILE_TYPE_MASK;
	return mode === UNIX_SYMBOLIC_LINK;
}

/** Inflates one entry. Only `stored` and `deflate` are accepted. */
export function readZipEntryData(buffer: Buffer, entry: ZipEntry): Buffer {
	const local = entry.localHeaderOffset;
	if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== LOCAL_FILE_HEADER) {
		throw new Error(`corrupt ZIP archive (no local header for ${entry.name})`);
	}
	const nameLength = buffer.readUInt16LE(local + 26);
	const extraLength = buffer.readUInt16LE(local + 28);
	const dataStart = local + 30 + nameLength + extraLength;
	const dataEnd = dataStart + entry.compressedSize;
	if (dataEnd > buffer.length) {
		throw new Error(`corrupt ZIP archive (truncated data for ${entry.name})`);
	}
	const compressed = buffer.subarray(dataStart, dataEnd);
	let data: Buffer;
	if (entry.method === STORED) {
		data = Buffer.from(compressed);
	} else if (entry.method === DEFLATED) {
		try {
			data = inflateRawSync(compressed);
		} catch (error) {
			throw new Error(`cannot inflate ${entry.name}: ${describeError(error)}`);
		}
	} else {
		throw new Error(`unsupported ZIP compression method ${entry.method} for ${entry.name}`);
	}
	if (entry.uncompressedSize !== 0 && data.length !== entry.uncompressedSize) {
		throw new Error(
			`corrupt ZIP archive (${entry.name}: expected ${entry.uncompressedSize} bytes, inflated ${data.length})`,
		);
	}
	return data;
}

/**
 * Normalizes an archive entry name into a relative path below the target directory.
 * Returns null for names that could escape it: absolute paths, drive letters, `..`
 * segments, backslash separators and NUL bytes.
 */
export function normalizeArchivePath(name: string): string | null {
	if (name.includes("\\") || name.includes("\0")) return null;
	if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return null;
	const segments: string[] = [];
	for (const segment of name.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") return null;
		segments.push(segment);
	}
	return segments.length === 0 ? null : segments.join("/");
}

/** Resolves a normalized entry path inside `directory`, refusing any escape. */
export function resolveInside(directory: string, relativePath: string): string {
	const base = resolve(directory);
	const target = resolve(base, relativePath);
	if (target !== base && !target.startsWith(base + sep)) {
		throw new Error(`refusing to write outside ${base}: ${relativePath}`);
	}
	return target;
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export interface ExtractedAsset {
	readonly path: string;
	readonly bytes: number;
}

export interface ExtractionResult {
	readonly files: ExtractedAsset[];
	readonly totalBytes: number;
	readonly skippedEntries: number;
	readonly skippedDirectories: number;
}

export interface ExtractOptions {
	readonly buffer: Buffer;
	readonly whitelist: AssetWhitelist;
	readonly destination: string;
	readonly log?: (message: string) => void;
}

/**
 * Extracts every whitelisted regular file into `destination` (created recursively).
 * Symlink and traversal entries are rejected, not skipped: an archive that carries them
 * is not the pinned war and must not be extracted "as far as possible".
 */
export function extractDrawioAssets(options: ExtractOptions): ExtractionResult {
	const log = options.log ?? (() => {});
	const entries = readZipEntries(options.buffer);
	const files: ExtractedAsset[] = [];
	const seen = new Set<string>();
	let totalBytes = 0;
	let skippedEntries = 0;
	let skippedDirectories = 0;
	for (const entry of entries) {
		if (zipEntryIsDirectory(entry)) {
			skippedDirectories += 1;
			continue;
		}
		const normalized = normalizeArchivePath(entry.name);
		if (normalized === null) {
			// A non-directory entry that cannot be reduced to a safe relative path means the
			// archive is not the pinned war. Stop instead of extracting "as far as possible".
			throw new Error(`refusing unsafe archive entry: ${JSON.stringify(entry.name)}`);
		}
		if (!matchesWhitelist(options.whitelist, normalized)) {
			skippedEntries += 1;
			continue;
		}
		if (zipEntryIsSymbolicLink(entry)) {
			throw new Error(`refusing symbolic link archive entry: ${entry.name}`);
		}
		if (seen.has(normalized)) {
			throw new Error(`duplicate archive entry: ${normalized}`);
		}
		seen.add(normalized);
		const data = readZipEntryData(options.buffer, entry);
		const target = resolveInside(options.destination, normalized);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, data);
		files.push({ path: normalized, bytes: data.length });
		totalBytes += data.length;
	}
	files.sort((left, right) => left.path.localeCompare(right.path));
	log(`  ${entries.length} entries, ${files.length} selected, ${skippedEntries} skipped`);
	return { files, totalBytes, skippedEntries, skippedDirectories };
}

// ---------------------------------------------------------------------------
// Prepared manifest (written next to the assets)
// ---------------------------------------------------------------------------

export const PREPARED_MANIFEST_FILE = "VERSION.json";

export interface PreparedAssetFile {
	readonly path: string;
	readonly bytes: number;
}

export interface PreparedManifest {
	readonly version: string;
	readonly source: string;
	readonly warSha256: string;
	readonly extractedAt: string;
	readonly fileCount: number;
	readonly totalBytes: number;
	readonly files: readonly PreparedAssetFile[];
}

export function parsePreparedManifest(raw: unknown): PreparedManifest {
	if (typeof raw !== "object" || raw === null) throw new Error("VERSION.json must be an object");
	const record = raw as Record<string, unknown>;
	const { version, source, warSha256, extractedAt, fileCount, totalBytes, files } = record;
	if (typeof version !== "string") throw new Error('VERSION.json: missing "version"');
	if (typeof source !== "string") throw new Error('VERSION.json: missing "source"');
	if (typeof warSha256 !== "string") throw new Error('VERSION.json: missing "warSha256"');
	if (typeof extractedAt !== "string") throw new Error('VERSION.json: missing "extractedAt"');
	if (typeof fileCount !== "number" || !Number.isSafeInteger(fileCount)) {
		throw new Error('VERSION.json: missing "fileCount"');
	}
	if (typeof totalBytes !== "number" || !Number.isSafeInteger(totalBytes)) {
		throw new Error('VERSION.json: missing "totalBytes"');
	}
	if (!Array.isArray(files)) throw new Error('VERSION.json: missing "files"');
	const parsed: PreparedAssetFile[] = files.map((item, index) => {
		if (typeof item !== "object" || item === null) {
			throw new Error(`VERSION.json: files[${index}] must be an object`);
		}
		const entry = item as Record<string, unknown>;
		if (typeof entry.path !== "string" || typeof entry.bytes !== "number") {
			throw new Error(`VERSION.json: files[${index}] needs "path" and "bytes"`);
		}
		return { path: entry.path, bytes: entry.bytes };
	});
	return { version, source, warSha256, extractedAt, fileCount, totalBytes, files: parsed };
}

export function readPreparedManifest(directory: string): PreparedManifest | null {
	const path = join(directory, PREPARED_MANIFEST_FILE);
	if (!existsSync(path)) return null;
	return parsePreparedManifest(JSON.parse(readFileSync(path, "utf8")));
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export interface AssetInspection {
	readonly ok: boolean;
	readonly problems: string[];
	readonly manifest: PreparedManifest | null;
}

export interface InspectOptions {
	readonly targetDir: string;
	readonly version: DrawioVersion;
	readonly whitelist?: AssetWhitelist;
}

/**
 * Compares an extracted tree against the pinned version and its own recorded file list.
 * Used by `--check` and as the idempotency fast path, so a partial or stale extraction is
 * never mistaken for a prepared one.
 */
export function inspectPreparedAssets(options: InspectOptions): AssetInspection {
	const problems: string[] = [];
	let manifest: PreparedManifest | null = null;
	try {
		manifest = readPreparedManifest(options.targetDir);
	} catch (error) {
		return {
			ok: false,
			problems: [`VERSION.json is unreadable: ${describeError(error)}`],
			manifest: null,
		};
	}
	if (manifest === null) {
		return {
			ok: false,
			problems: [`${PREPARED_MANIFEST_FILE} is missing in ${options.targetDir}`],
			manifest: null,
		};
	}
	if (manifest.version !== options.version.version) {
		problems.push(
			`VERSION.json pins ${manifest.version} but vendor/drawio/version.json pins ${options.version.version}`,
		);
	}
	if (manifest.warSha256 !== options.version.sha256) {
		problems.push("VERSION.json records a different war SHA-256 than vendor/drawio/version.json");
	}
	if (manifest.files.length !== manifest.fileCount) {
		problems.push(
			`VERSION.json lists ${manifest.files.length} files but declares fileCount ${manifest.fileCount}`,
		);
	}
	const recordedBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
	if (recordedBytes !== manifest.totalBytes) {
		problems.push(
			`VERSION.json records ${manifest.totalBytes} bytes but its file list sums to ${recordedBytes}`,
		);
	}
	const present = new Set<string>();
	for (const file of manifest.files) {
		const normalized = normalizeArchivePath(file.path);
		if (normalized === null || normalized !== file.path) {
			problems.push(`VERSION.json lists an unsafe path: ${JSON.stringify(file.path)}`);
			continue;
		}
		present.add(normalized);
		const target = resolveInside(options.targetDir, normalized);
		let size: number;
		try {
			const stats = statSync(target);
			if (!stats.isFile()) {
				problems.push(`not a regular file: ${normalized}`);
				continue;
			}
			size = stats.size;
		} catch {
			problems.push(`missing file: ${normalized}`);
			continue;
		}
		if (size !== file.bytes) {
			problems.push(`wrong size: ${normalized} (expected ${file.bytes}, found ${size})`);
		}
	}
	if (!present.has("index.html")) {
		problems.push("required editor entry point index.html is not part of the extraction");
	}
	if (options.whitelist) {
		for (const path of literalWhitelistPaths(options.whitelist)) {
			if (!present.has(path)) {
				problems.push(`whitelist entry not recorded in VERSION.json: ${path} (re-run prepare)`);
			}
		}
	}
	return { ok: problems.length === 0, problems, manifest };
}

// ---------------------------------------------------------------------------
// War acquisition
// ---------------------------------------------------------------------------

export function sha256(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function proxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
	for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
		const value = env[name]?.trim();
		if (value) return value;
	}
	return undefined;
}

/**
 * Strips embedded credentials (userinfo) from a proxy URL before logging.
 */
export function redactProxyUrl(raw: string): string {
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
		const at = raw.lastIndexOf("@");
		if (at !== -1) {
			return `[redacted]@${raw.slice(at + 1)}`;
		}
		return raw;
	}
	try {
		const parsed = new URL(raw);
		if (parsed.username || parsed.password) {
			parsed.username = "";
			parsed.password = "";
		}
		return parsed.toString().replace(/\/$/, "");
	} catch {
		const at = raw.lastIndexOf("@");
		if (at !== -1) {
			return `[redacted]@${raw.slice(at + 1)}`;
		}
		return raw;
	}
}

/**
 * Reads the war from `NF_DRAWIO_WAR` or downloads it. The SHA-256 check happens in the
 * caller so both paths are verified identically.
 */
export async function acquireWar(
	version: DrawioVersion,
	log: (message: string) => void,
	env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer> {
	const local = env.NF_DRAWIO_WAR?.trim();
	if (local) {
		log(`→ Using local war ${local}`);
		return readFileSync(local);
	}
	const proxy = proxyUrl(env);
	log(
		`→ Downloading draw.io ${version.version} (${formatBytes(version.bytes)})${
			proxy ? ` via ${redactProxyUrl(proxy)}` : ""
		}`,
	);
	try {
		const response = await fetch(version.url, { redirect: "follow" });
		if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
		return Buffer.from(await response.arrayBuffer());
	} catch (error) {
		log(`⚠ fetch failed (${describeError(error)}); retrying with curl`);
		return downloadWarWithCurl(version.url, proxy);
	}
}

function downloadWarWithCurl(url: string, proxy: string | undefined): Buffer {
	const directory = mkdtempSync(join(tmpdir(), "nf-drawio-war-"));
	const output = join(directory, "draw.war");
	try {
		const args = ["curl", "--fail", "--location", "--silent", "--show-error", "--output", output];
		if (proxy) args.push("--proxy", proxy);
		args.push(url);
		const result = Bun.spawnSync(args, { stdout: "inherit", stderr: "inherit" });
		if (result.exitCode !== 0) {
			throw new Error(`curl could not download the war (exit code ${result.exitCode})`);
		}
		return readFileSync(output);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export function verifyWar(version: DrawioVersion, buffer: Buffer): void {
	if (buffer.length !== version.bytes) {
		throw new Error(
			`war size mismatch: expected ${version.bytes} bytes, got ${buffer.length}. ` +
				"Either the download was truncated or vendor/drawio/version.json is stale.",
		);
	}
	const actual = sha256(buffer);
	if (actual !== version.sha256) {
		throw new Error(
			`war sha256 mismatch: expected ${version.sha256}, got ${actual}. ` +
				"Refusing to extract an unverified archive; check vendor/drawio/version.json.",
		);
	}
}

// ---------------------------------------------------------------------------
// Staging and atomic replacement
// ---------------------------------------------------------------------------

/** Writes the prepared tree beside the target, then swaps it in. */
export function replaceDirectory(staging: string, target: string): void {
	const backup = `${target}.previous-${process.pid}`;
	const hadTarget = existsSync(target);
	if (hadTarget) {
		try {
			renameSync(target, backup);
		} catch (error) {
			// Cross-device: the staging directory lives beside the target, so this only
			// happens on exotic mounts; fall back to remove-then-rename.
			if (!isCrossDeviceError(error)) throw error;
			rmSync(target, { recursive: true, force: true });
		}
	}
	try {
		renameSync(staging, target);
	} catch (error) {
		if (existsSync(backup)) renameSync(backup, target);
		if (!isCrossDeviceError(error)) throw error;
		rmSync(target, { recursive: true, force: true });
		renameSync(staging, target);
	}
	if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
}

function isCrossDeviceError(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "EXDEV"
	);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export interface AssetPaths {
	readonly versionFile: string;
	readonly whitelistFile: string;
	readonly targetDir: string;
}

export function resolveAssetPaths(env: NodeJS.ProcessEnv = process.env): AssetPaths {
	const root = env.NF_DRAWIO_ROOT?.trim() || join(import.meta.dir, "..");
	return {
		versionFile:
			env.NF_DRAWIO_VERSION_FILE?.trim() || join(root, "vendor", "drawio", "version.json"),
		whitelistFile:
			env.NF_DRAWIO_WHITELIST_FILE?.trim() || join(root, "vendor", "drawio", "files.txt"),
		targetDir: env.NF_DRAWIO_TARGET?.trim() || join(root, "frontend", "public", "drawio"),
	};
}

function readVersion(paths: AssetPaths): DrawioVersion {
	if (!existsSync(paths.versionFile)) {
		throw new Error(`missing ${paths.versionFile}`);
	}
	return parseVersionManifest(JSON.parse(readFileSync(paths.versionFile, "utf8")));
}

function readWhitelist(paths: AssetPaths): AssetWhitelist {
	if (!existsSync(paths.whitelistFile)) throw new Error(`missing ${paths.whitelistFile}`);
	return parseWhitelist(readFileSync(paths.whitelistFile, "utf8"));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const log = (message: string): void => console.log(message);

function reportInspection(paths: AssetPaths, inspection: AssetInspection): void {
	if (inspection.ok && inspection.manifest) {
		log(
			`✓ draw.io editor assets are ready: ${inspection.manifest.version}, ` +
				`${inspection.manifest.fileCount} files, ${formatBytes(inspection.manifest.totalBytes)}`,
		);
		log(`  ${paths.targetDir}`);
		return;
	}
	console.error("❌ draw.io editor assets are missing or stale:");
	for (const problem of inspection.problems) console.error(`  - ${problem}`);
	console.error("  Run `bun run prepare:drawio` to download and extract them.");
}

function runCheck(paths: AssetPaths, version: DrawioVersion, whitelist: AssetWhitelist): number {
	log(`→ Checking draw.io editor assets in ${paths.targetDir}`);
	const inspection = inspectPreparedAssets({
		targetDir: paths.targetDir,
		version,
		whitelist,
	});
	reportInspection(paths, inspection);
	return inspection.ok ? 0 : 1;
}

async function runPrepare(
	paths: AssetPaths,
	version: DrawioVersion,
	whitelist: AssetWhitelist,
	env: NodeJS.ProcessEnv,
): Promise<number> {
	const existing = inspectPreparedAssets({
		targetDir: paths.targetDir,
		version,
		whitelist,
	});
	if (existing.ok && existing.manifest) {
		log(
			`✓ draw.io editor assets already prepared (${existing.manifest.version}, ` +
				`${existing.manifest.fileCount} files, ${formatBytes(existing.manifest.totalBytes)}) — skipping`,
		);
		return 0;
	}
	if (existing.manifest !== null) {
		log(`→ Re-extracting: ${existing.problems.length} problem(s) with the current tree`);
		for (const problem of existing.problems.slice(0, 5)) log(`  - ${problem}`);
	}

	const started = performance.now();
	const war = await acquireWar(version, log, env);
	verifyWar(version, war);
	log(`✓ war verified: ${formatBytes(war.length)}, sha256 ${version.sha256.slice(0, 16)}…`);

	const staging = mkdtempSync(join(prepareParent(paths.targetDir), ".drawio-staging-"));
	try {
		log("→ Extracting whitelisted entries");
		const extraction = extractDrawioAssets({
			buffer: war,
			whitelist,
			destination: staging,
			log,
		});
		if (extraction.files.length === 0) {
			throw new Error("the whitelist selected no files from the war");
		}
		const manifest: PreparedManifest = {
			version: version.version,
			source: version.url,
			warSha256: version.sha256,
			extractedAt: new Date().toISOString(),
			fileCount: extraction.files.length,
			totalBytes: extraction.totalBytes,
			files: extraction.files,
		};
		writeFileSync(
			join(staging, PREPARED_MANIFEST_FILE),
			`${JSON.stringify(manifest, null, "\t")}\n`,
		);
		replaceDirectory(staging, paths.targetDir);
		const elapsed = ((performance.now() - started) / 1000).toFixed(1);
		log(
			`✓ draw.io ${version.version}: ${extraction.files.length} files, ` +
				`${formatBytes(extraction.totalBytes)} (${elapsed}s)`,
		);
		log(`  ${paths.targetDir}`);
		return 0;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function prepareParent(targetDir: string): string {
	const parent = dirname(resolve(targetDir));
	mkdirSync(parent, { recursive: true });
	return parent;
}

async function main(argv: readonly string[]): Promise<number> {
	const unknown = argv.filter((argument) => argument !== "--check");
	if (unknown.length > 0) {
		console.error(`Unknown argument(s): ${unknown.join(" ")}`);
		console.error("Usage: bun scripts/prepare-drawio-assets.ts [--check]");
		return 2;
	}
	const check = argv.includes("--check");
	const paths = resolveAssetPaths();
	const version = readVersion(paths);
	const whitelist = readWhitelist(paths);
	if (check) return runCheck(paths, version, whitelist);
	return await runPrepare(paths, version, whitelist, process.env);
}

if (import.meta.main) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		console.error(`❌ ${describeError(error)}`);
		process.exitCode = 1;
	}
}
