/**
 * Shared model for per-category default file openers and custom external openers
 * (Issue #1173: open in VS Code / idea / code-insiders, custom label and command).
 *
 * Pure TypeScript only (no Node or DOM imports) so the Zod validator, the fs route,
 * the settings card and the file tree all resolve categories and argument templates
 * through the exact same functions.
 */

import { isDocumentFilePath, isLegacyDocumentFilePath } from "./document-file-extensions";
import { getFileReferenceImageMimeType } from "./file-reference-image";

export const FILE_OPEN_CATEGORIES = [
	"text",
	"markdown",
	"image",
	"pdf",
	"document",
	"archive",
	"other",
] as const;

export type FileOpenCategory = (typeof FILE_OPEN_CATEGORIES)[number];

/** Built-in NarraFork internal viewer/editor opener id. */
export const INTERNAL_FILE_OPENER_ID = "narrafork";
/** OS default application opener id. */
export const SYSTEM_FILE_OPENER_ID = "system";

export const CUSTOM_FILE_OPENER_ID_PREFIX = "custom-";
export const MAX_CUSTOM_FILE_OPENERS = 32;
export const MAX_FILE_OPEN_CONFIG_BYTES = 16 * 1024;

export interface CustomFileOpener {
	id: string;
	label: string;
	/** Executable name or absolute binary path; never passed through a shell. */
	command: string;
	/** Argument template supporting {path}, {dir}, {name}, {line}. */
	args: string;
}

export type FileOpenDefaults = Partial<Record<FileOpenCategory, string>>;

export interface FileOpenConfig {
	defaults: FileOpenDefaults;
	openers: CustomFileOpener[];
}

export const DEFAULT_FILE_OPEN_CONFIG: FileOpenConfig = { defaults: {}, openers: [] };

const ZIP_FAMILY_EXTENSIONS = new Set([
	"zip",
	"jar",
	"war",
	"ear",
	"aar",
	"apk",
	"whl",
	"vsix",
	"nupkg",
	"xpi",
	"epub",
]);

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd"]);
const PDF_EXTENSIONS = new Set(["pdf"]);
const OFFICE_EXTENSIONS = new Set([
	"docx",
	"docm",
	"doc",
	"dot",
	"xlsx",
	"xlsm",
	"xls",
	"pptx",
	"ppt",
	"odt",
	"ods",
	"odp",
	"rtf",
]);
/** Known non-text binary formats that fall into `other` rather than `text`. */
const OTHER_BINARY_EXTENSIONS = new Set([
	"exe",
	"dll",
	"so",
	"dylib",
	"bin",
	"msi",
	"dmg",
	"iso",
	"img",
	"7z",
	"tar",
	"gz",
	"tgz",
	"bz2",
	"xz",
	"rar",
	"mp3",
	"mp4",
	"wav",
	"avi",
	"mov",
	"webm",
	"mkv",
	"flac",
	"ttf",
	"otf",
	"woff",
	"woff2",
	"ico",
	"icns",
]);

export function fileOpenExtension(filePath: string): string {
	const name = filePath.split(/[\\/]/u).pop() ?? "";
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return "";
	return name.slice(dot + 1).toLowerCase();
}

export function isArchiveExtension(extension: string): boolean {
	return ZIP_FAMILY_EXTENSIONS.has(extension);
}

/** Classify a path into one of the seven configurable default-opener buckets. */
export function resolveFileOpenCategory(filePath: string): FileOpenCategory {
	const ext = fileOpenExtension(filePath);
	if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
	if (PDF_EXTENSIONS.has(ext)) return "pdf";
	if (getFileReferenceImageMimeType(filePath)) return "image";
	if (
		OFFICE_EXTENSIONS.has(ext) ||
		isDocumentFilePath(filePath) ||
		isLegacyDocumentFilePath(filePath)
	) {
		return "document";
	}
	if (isArchiveExtension(ext)) return "archive";
	if (!ext || OTHER_BINARY_EXTENSIONS.has(ext)) {
		// Files without an extension are treated as text (README, LICENSE, Dockerfile, scripts).
		return ext ? "other" : "text";
	}
	return "text";
}

/**
 * Tokenize an argument template into argv entries.
 *
 * Supports double/single quotes and backslash escapes outside single quotes (and
 * `\"`/`\\` inside double quotes). Throws on an unclosed quote so settings validation
 * can surface the mistake before it reaches spawn.
 */
export function parseOpenerArgs(template: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < template.length; i++) {
		const ch = template[i]!;
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && (template[i + 1] === '"' || template[i + 1] === "\\")) {
				current += template[++i];
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
		} else if (/\s/u.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
		} else if (ch === "\\") {
			if (i + 1 < template.length) {
				current += template[++i];
				hasToken = true;
			} else {
				throw new Error("Argument template ends with an unescaped backslash");
			}
		} else {
			current += ch;
			hasToken = true;
		}
	}
	if (quote !== null) throw new Error("Argument template has an unclosed quote");
	if (hasToken) tokens.push(current);
	return tokens;
}

export interface FileOpenerTarget {
	path: string;
	line?: number;
}

function replacePlaceholders(token: string, target: FileOpenerTarget): string {
	const dir = target.path.replace(/[\\/][^\\/]*$/u, "") || "/";
	const name = target.path.split(/[\\/]/u).pop() ?? target.path;
	const line = String(Math.max(1, Math.floor(target.line ?? 1)));
	return token
		.replaceAll("{path}", target.path)
		.replaceAll("{dir}", dir)
		.replaceAll("{name}", name)
		.replaceAll("{line}", line);
}

export interface ExpandedOpenerCommand {
	command: string;
	args: string[];
}

/**
 * Expand a custom opener's command + args template for `target`.
 * When the template has no `{path}` placeholder, append the file path as the last argument
 * so a bare `code` or `idea` command works out of the box.
 */
export function expandOpenerCommand(
	opener: Pick<CustomFileOpener, "command" | "args">,
	target: FileOpenerTarget,
): ExpandedOpenerCommand {
	const rawArgs = parseOpenerArgs(opener.args);
	const hasPathPlaceholder = rawArgs.some((token) => token.includes("{path}"));
	const expanded = rawArgs.map((token) => replacePlaceholders(token, target));
	if (!hasPathPlaceholder) expanded.push(target.path);
	return { command: opener.command.trim(), args: expanded };
}

/** Validate a command string so it cannot smuggle shell syntax or empty executables. */
export function isValidOpenerCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed || trimmed.length > 200) return false;
	if (/[\0\r\n;&|<>`$]/u.test(trimmed)) return false;
	return true;
}

/** Build a `FileOpenerTarget` for a path while handling both POSIX and Windows separators. */
export function buildFileOpenerCommandPreview(
	opener: Pick<CustomFileOpener, "command" | "args">,
	samplePath = "/home/user/project/src/index.ts",
): string {
	try {
		const expanded = expandOpenerCommand(opener, { path: samplePath });
		return [expanded.command, ...expanded.args]
			.map((part) => (/\s/u.test(part) ? JSON.stringify(part) : part))
			.join(" ");
	} catch {
		return `${opener.command} ${opener.args}`.trim();
	}
}

export function isFileOpenCategory(value: unknown): value is FileOpenCategory {
	return typeof value === "string" && (FILE_OPEN_CATEGORIES as readonly string[]).includes(value);
}

/** Whether a reference string names a configured custom opener or a built-in one. */
export function isValidOpenerReference(
	value: string,
	openers: readonly CustomFileOpener[],
): boolean {
	if (value === INTERNAL_FILE_OPENER_ID || value === SYSTEM_FILE_OPENER_ID) return true;
	return value.startsWith(CUSTOM_FILE_OPENER_ID_PREFIX) && openers.some((o) => o.id === value);
}

/**
 * Tolerant normalizer for stored/loaded JSON. Invalid entries are dropped rather than
 * failing the whole preferences read (a bad row must never lock a user out of settings).
 */
export function normalizeFileOpenConfig(value: unknown): FileOpenConfig {
	if (!value || typeof value !== "object") return { defaults: {}, openers: [] };
	const raw = value as { defaults?: unknown; openers?: unknown };
	const openers: CustomFileOpener[] = [];
	const seenIds = new Set<string>();
	if (Array.isArray(raw.openers)) {
		for (const item of raw.openers) {
			if (openers.length >= MAX_CUSTOM_FILE_OPENERS) break;
			if (!item || typeof item !== "object") continue;
			const candidate = item as Partial<CustomFileOpener>;
			if (
				typeof candidate.id !== "string" ||
				!candidate.id.startsWith(CUSTOM_FILE_OPENER_ID_PREFIX) ||
				candidate.id.length > 64 ||
				seenIds.has(candidate.id) ||
				typeof candidate.label !== "string" ||
				!candidate.label.trim() ||
				candidate.label.length > 60 ||
				typeof candidate.command !== "string" ||
				!isValidOpenerCommand(candidate.command) ||
				typeof candidate.args !== "string" ||
				candidate.args.length > 500 ||
				/[;\0\r\n]/u.test(candidate.args)
			) {
				continue;
			}
			try {
				parseOpenerArgs(candidate.args);
			} catch {
				continue;
			}
			seenIds.add(candidate.id);
			openers.push({
				id: candidate.id,
				label: candidate.label.trim(),
				command: candidate.command.trim(),
				args: candidate.args,
			});
		}
	}
	const defaults: FileOpenDefaults = {};
	if (raw.defaults && typeof raw.defaults === "object") {
		for (const category of FILE_OPEN_CATEGORIES) {
			const ref = (raw.defaults as Record<string, unknown>)[category];
			if (typeof ref === "string" && isValidOpenerReference(ref, openers)) {
				defaults[category] = ref;
			}
		}
	}
	return { defaults, openers };
}

export function parseStoredFileOpenConfig(stored: unknown): FileOpenConfig {
	if (typeof stored !== "string") return normalizeFileOpenConfig(stored);
	try {
		return normalizeFileOpenConfig(JSON.parse(stored));
	} catch {
		return { defaults: {}, openers: [] };
	}
}

/**
 * Resolve the effective opener id for a category.
 * Falls back to NarraFork internal when unset, when a referenced custom opener was deleted,
 * or when the resolved target is external but this browser cannot launch on the server desktop.
 */
export function resolveDefaultOpener(
	category: FileOpenCategory,
	config: FileOpenConfig,
	options: { externalAllowed: boolean },
): string {
	const ref = config.defaults[category];
	if (!ref || ref === INTERNAL_FILE_OPENER_ID) return INTERNAL_FILE_OPENER_ID;
	const isExternal = ref === SYSTEM_FILE_OPENER_ID || config.openers.some((o) => o.id === ref);
	if (!isExternal || !options.externalAllowed) return INTERNAL_FILE_OPENER_ID;
	return ref;
}

export interface FileOpenerPreset {
	label: string;
	command: string;
	args: string;
}

/** One-click presets offered in Settings → Conversation → File openers. */
export const FILE_OPENER_PRESETS: readonly FileOpenerPreset[] = [
	{ label: "VS Code", command: "code", args: "{path}" },
	{ label: "VS Code Insiders", command: "code-insiders", args: "{path}" },
	{ label: "Cursor", command: "cursor", args: "{path}" },
	{ label: "IntelliJ IDEA", command: "idea", args: "--line {line} {path}" },
	{ label: "WebStorm", command: "webstorm", args: "--line {line} {path}" },
	{ label: "GoLand", command: "goland", args: "--line {line} {path}" },
	{ label: "PyCharm", command: "pycharm", args: "--line {line} {path}" },
];
