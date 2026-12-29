import type { BuildConfig } from "bun";

/** Keep local and release builds on the same minified, embedded-asset recipe. */
export const COMPILED_BUILD_OPTIONS = {
	target: "bun",
	// Function names survive minification so CPU profiles and the main-thread profiler name the
	// code that ran (`keepNames` restores `.name`, which is what JSC's sampler reports).
	minify: { whitespace: true, syntax: true, identifiers: true, keepNames: true },
	splitting: true,
	// Start without parsing the whole server: each module's top level is stored compiled. Nested
	// functions (depth > 0) would start no faster and add tens of MB, also to every update patch.
	format: "esm",
	bytecode: true,
	bytecodeDepth: 0,
	// Without AOT, trim removes Bun's CLI but keeps runtime code loading for plugins.
	compile: { trim: true },
	naming: { asset: "[dir]/[name].[ext]" },
	external: ["electron"],
} satisfies Partial<BuildConfig>;

export function runtimeBuildDefines(buildId: string, local: boolean): Record<string, string> {
	return {
		__NARRAFORK_RUNTIME_BUILD_ID__: JSON.stringify(buildId),
		__NARRAFORK_LOCAL_RUNTIME__: JSON.stringify(local),
	};
}

export function compiledBuildArguments(
	profileArgs: readonly string[] = ["--minify", "--keep-names"],
): string[] {
	return [
		"--compile",
		...profileArgs,
		...(COMPILED_BUILD_OPTIONS.splitting ? ["--splitting"] : []),
		...(COMPILED_BUILD_OPTIONS.compile.trim ? ["--trim"] : []),
		"--bytecode",
		`--format=${COMPILED_BUILD_OPTIONS.format}`,
		`--bytecode-depth=${COMPILED_BUILD_OPTIONS.bytecodeDepth}`,
		`--asset-naming=${COMPILED_BUILD_OPTIONS.naming.asset}`,
		...COMPILED_BUILD_OPTIONS.external.map((name) => `--external=${name}`),
		"--no-compile-autoload-bunfig",
		"--no-compile-autoload-tsconfig",
		"--no-compile-autoload-package-json",
	];
}
