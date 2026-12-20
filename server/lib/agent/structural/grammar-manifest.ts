/**
 * Pinned tree-sitter grammar manifest.
 *
 * Except for Bash, grammars are downloaded on demand to `~/.narrafork/grammars/`.
 * This manifest pins executable WebAssembly: derive sizes and SHA-256 from the
 * integrity-checked npm tarball, never from the response being installed.
 *
 * On engine or grammar upgrades, verify actual parses, not just the ABI:
 * web-tree-sitter 0.27.2 requires dylink.0 and cannot load the legacy dylink
 * modules from tree-sitter-wasms@0.1.13.
 */
export const GRAMMAR_PACKAGE_VERSION = "2.0.5";
export const GRAMMAR_LANGUAGE_ABI = 15;

/**
 * How much structural fidelity a grammar can actually deliver.
 *
 * The distinction matters because downloading a grammar is not sufficient to make
 * StructView work on it: the provider also needs to know which node types are
 * declarations. A grammar with no declaration table would parse fine and report
 * nothing, which reads to the user like "this file has no structure" rather than
 * "we do not know how to read this language".
 *
 * - `verified`: hand-written declaration table, exact results.
 * - `generic`: no table; falls back to cross-language heuristics. Real results, but
 *   some declaration forms will be missed, and the tool says so.
 */
export type GrammarTier = "verified" | "generic";

export interface GrammarManifestEntry {
	/** Language id used everywhere else (settings, API, cache filenames). */
	id: string;
	/** Display name for the settings UI. */
	label: string;
	/** Basename inside the CDN package (`out/<wasmName>/tree-sitter-<wasmName>.wasm`). */
	wasmName: string;
	/** Expected sha256 of the wasm file, lowercase hex. */
	sha256: string;
	/** Expected byte size — a cheap pre-check before hashing. */
	bytes: number;
	/** File extensions that map to this language, lowercase and dot-prefixed. */
	extensions: string[];
	/** Structural fidelity available for this language. */
	tier: GrammarTier;
	/**
	 * Language ABI reported by the grammar when loaded, recorded from a real load.
	 *
	 * Kept because the engine accepts a RANGE of ABIs and the boundary moves when
	 * web-tree-sitter is upgraded; without it, diagnosing "this grammar stopped
	 * working" would mean re-probing all of them.
	 */
	abi: number;
	/** Known limitation, surfaced in the settings UI. */
	note?: string;
	/**
	 * Shipped inside the binary rather than downloaded.
	 *
	 * Only shell qualifies: bash command analysis needs it on every tool call, so the
	 * package is a pinned dependency and the wasm is embedded as an asset. Such a grammar
	 * is always available, is never fetched, and cannot be removed — deleting it would
	 * break bash analysis while freeing nothing, since the bytes live in the executable.
	 *
	 * NOTE: `sha256`/`bytes` describe the CDN build, which is a DIFFERENT build from the
	 * embedded one. They are not used to verify a builtin grammar.
	 */
	builtin?: boolean;
}

/**
 * Historical exclusions from the previous grammar distribution. These languages
 * have not been validated for the new package and are still outside the allow-list.
 */
export const EXCLUDED_GRAMMARS: ReadonlyArray<{ id: string; reason: string }> = [
	{ id: "yaml", reason: "Previous build failed during parsing. New build not yet verified." },
	{ id: "elm", reason: "Previous build failed to load. New build not yet verified." },
	{ id: "ql", reason: "Previous build failed to load. New build not yet verified." },
	{ id: "embedded_template", reason: "No verified declaration structure." },
	{ id: "objc", reason: "Not yet verified for structural parsing." },
	{ id: "tlaplus", reason: "Specialised formal-specification language." },
	{ id: "systemrdl", reason: "Specialised hardware-description language." },
	{ id: "rescript", reason: "Niche; no declaration table and unverified heuristics." },
	{ id: "elisp", reason: "Niche; s-expression structure does not map to the outline model." },
];

export const GRAMMAR_MANIFEST: readonly GrammarManifestEntry[] = [
	{
		id: "typescript",
		label: "TypeScript",
		wasmName: "typescript",
		sha256: "ee37a93a0cd87175159e200eae40813976219e02706a35c499b7a794aec751bf",
		bytes: 1_429_137,
		extensions: [".ts", ".mts", ".cts"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "tsx",
		label: "TypeScript (TSX)",
		wasmName: "tsx",
		sha256: "85894a1fc517597463e445bf9c106f6053a8602a598d4265467c92d534349dfc",
		bytes: 1_461_281,
		extensions: [".tsx"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "javascript",
		label: "JavaScript",
		wasmName: "javascript",
		sha256: "078373a8daf703e75405e98f3b4dddf661cf884be01ad46862861da748615b81",
		bytes: 413_011,
		extensions: [".js", ".jsx", ".mjs", ".cjs"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "python",
		label: "Python",
		wasmName: "python",
		sha256: "2091d112a2989c54c2157a0a9a62c06d41a5ef3e40fd71f19cde7b4663bdd028",
		bytes: 456_587,
		extensions: [".py", ".pyi"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "go",
		label: "Go",
		wasmName: "go",
		sha256: "fd9af2da4da88b2537d4a33ce4739dd478cc5b141fdce4cdcf9a0e464b91b614",
		bytes: 217_720,
		extensions: [".go"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "rust",
		label: "Rust",
		wasmName: "rust",
		sha256: "dc7f9b4d182af6b8332b44cfb8d24c0b25892900b006af5ce7eafdef8c976d5a",
		bytes: 1_113_104,
		extensions: [".rs"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "java",
		label: "Java",
		wasmName: "java",
		sha256: "e430a1a344388d6d3bc9f87144dec0d204fca37fafe5f4ab23c51060972a2ac5",
		bytes: 419_586,
		extensions: [".java"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "c",
		label: "C",
		wasmName: "c",
		sha256: "7b80a64003e8ef8cde197329ee0167e9270f67663f2e6c6ef7d67b5425998aac",
		bytes: 625_921,
		extensions: [".c", ".h"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "cpp",
		label: "C++",
		wasmName: "cpp",
		sha256: "285a0d1da90e6cdea639ddf1b925ebca567d24b68d13c418ea92f5a6b7c099dd",
		bytes: 3_454_741,
		extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "c_sharp",
		label: "C#",
		wasmName: "c_sharp",
		sha256: "c43a94bd8b9c5e005618749c4f487438d775d1e79e99776ee25505e314496590",
		bytes: 7_252_162,
		extensions: [".cs"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "php",
		label: "PHP",
		wasmName: "php",
		sha256: "ff6dad3011d257e1952b1fbf523d37fca05825a43b304fc6dc38cf8a45ff7393",
		bytes: 1_059_504,
		extensions: [".php"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "ruby",
		label: "Ruby",
		wasmName: "ruby",
		sha256: "5f219ce0e82a90f8f0badc3d4cb26c4332495f380a58819f6cca8bfec8ed5597",
		bytes: 2_120_596,
		extensions: [".rb", ".rake", ".gemspec"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "kotlin",
		label: "Kotlin",
		wasmName: "kotlin",
		sha256: "82f658c6d6e07f0c2a421ab7e1308763fffa16627c7d10e9dd9f6f9a4f9ff25a",
		bytes: 4_086_561,
		extensions: [".kt", ".kts"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "swift",
		label: "Swift",
		wasmName: "swift",
		sha256: "3553bb4258b20fe3514c12a6e68d990036b9446e528283ec6ab79ede8854e791",
		bytes: 3_317_127,
		extensions: [".swift"],
		tier: "verified",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	// ── generic tier: parse correctly, but structure comes from cross-language rules ──
	{
		id: "bash",
		label: "Shell",
		wasmName: "bash",
		sha256: "5daf3f2ac1cea01a64cfd6878ef7d247310925a4c62238eb4b8c1feb5dce355a",
		bytes: 1_358_633,
		extensions: [".sh", ".bash", ".zsh"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Function definitions are detected; shell has little other declaration structure.",
		// Embedded: bash analysis parses every command line, so this one ships in the binary.
		builtin: true,
	},
	{
		id: "scala",
		label: "Scala",
		wasmName: "scala",
		sha256: "b77bab5adc8f838178ba469db065fa4a1aa250c419530e85fd2e470c080515e1",
		bytes: 3_850_225,
		extensions: [".scala", ".sc"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "zig",
		label: "Zig",
		wasmName: "zig",
		sha256: "c239344ce2612c87937445deb27af5083476fea7842b7bad6cf34c4db446c48a",
		bytes: 696_929,
		extensions: [".zig"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "dart",
		label: "Dart",
		wasmName: "dart",
		sha256: "c907bc445b561fc5e37a145e290ea0831932aea06e34b70045b655cecfa0050d",
		bytes: 1_199_984,
		extensions: [".dart"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "solidity",
		label: "Solidity",
		wasmName: "solidity",
		sha256: "6c3f6d55654a2eec52ebc5f631e18b64ec6b41a5d413e5da9375a327c79a0977",
		bytes: 511_141,
		extensions: [".sol"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "ocaml",
		label: "OCaml",
		wasmName: "ocaml",
		sha256: "1fff4309b43f7e1220998cfc0f3d0027ca5c8d68ccb0a67abb0b9480f4ec2935",
		bytes: 4_808_243,
		extensions: [".ml", ".mli"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "css",
		label: "CSS",
		wasmName: "css",
		sha256: "d6521207447381e7ac6a46884671f16806cf21e1146f7adbd4a2c097e6148a97",
		bytes: 128_779,
		extensions: [".css", ".scss"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Rule selectors are not declarations; expect a sparse outline. `print` is usually the better mode.",
	},
	{
		id: "html",
		label: "HTML",
		wasmName: "html",
		sha256: "586f702f79fb297bf6d040807c9c7b315023dc4e65633a9ed548676a23777151",
		bytes: 18_868,
		extensions: [".html", ".htm"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Markup has no declarations; useful mainly so mixed-language files parse at all.",
	},
	{
		id: "vue",
		label: "Vue",
		wasmName: "vue",
		sha256: "03bb3cec6e0f674f8648eb4b9d756ef18f780036cda5693ac25a7f238ebc08c5",
		bytes: 28_678,
		extensions: [".vue"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Only the SFC block structure is parsed; script contents need the JS/TS grammar and are not descended into.",
	},
	{
		id: "json",
		label: "JSON",
		wasmName: "json",
		sha256: "f60270905cfa2483e8444559620150c0a1a2b23684a9d4b8b79b4528887863bb",
		bytes: 6_188,
		extensions: [".json", ".jsonc"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Data, not code. Included because `print` addressing plus a valid parse is still useful.",
	},
	{
		id: "toml",
		label: "TOML",
		wasmName: "toml",
		sha256: "bc2d2401228d97654aedf56948b91d6f8f781fdf9733fcb9b9fd940562a89184",
		bytes: 25_053,
		extensions: [".toml"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Data, not code.",
	},
	{
		id: "lua",
		label: "Lua",
		wasmName: "lua",
		sha256: "aedb69dbe1d27c031dde44e40e4ebb3c709adc51097be9f4114c60d6bd0262a4",
		bytes: 49_530,
		extensions: [".lua"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
	},
	{
		id: "elixir",
		label: "Elixir",
		wasmName: "elixir",
		sha256: "a053cdfef489229d5f7e904f95a3f9cc9969714ee7744f5f986ee4b0f4abdd5e",
		bytes: 1_579_862,
		extensions: [".ex", ".exs"],
		tier: "generic",
		abi: GRAMMAR_LANGUAGE_ABI,
		note: "Elixir models `defmodule`/`def` as ordinary calls, so the generic rules cannot identify declarations. Parsing works; the outline will be near-empty.",
	},
];

const byId = new Map(GRAMMAR_MANIFEST.map((entry) => [entry.id, entry]));

const byExtension = new Map<string, GrammarManifestEntry>();
for (const entry of GRAMMAR_MANIFEST) {
	for (const ext of entry.extensions) byExtension.set(ext, entry);
}

/** Manifest entry for a language id, or null when the id is not in the allow-list. */
export function getGrammarEntry(languageId: string): GrammarManifestEntry | null {
	return byId.get(languageId) ?? null;
}

/**
 * Language id for a file extension (dot-prefixed, any case).
 *
 * Detection stops at the extension on purpose: content sniffing would mean
 * reading and guessing before we know whether a grammar is even installed.
 */
export function languageIdForExtension(extension: string): string | null {
	return byExtension.get(extension.toLowerCase())?.id ?? null;
}

/** Whether a language id is a known, allow-listed grammar. */
export function isKnownGrammarLanguage(languageId: string): boolean {
	return byId.has(languageId);
}
