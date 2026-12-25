/**
 * bunx / npx 这类命令先找本地安装的包，找不到就按名字从 registry 下载并立即执行。
 * 名字对不等于包对：`bunx biome` 装的是无关的同名包，没人注册的名字谁都能抢注。
 * 这里找出一条命令里会触发下载的包，供权限层要求批准、危险反思要求核验。
 */
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { TargetPathSemantics } from "./execution/path-semantics";

/** 目标机器上某个路径是否存在。读不到一律算不存在。 */
export type PathExists = (path: string) => Promise<boolean>;

export const localPathExists: PathExists = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);

const RUNNERS = new Set(["bunx", "npx", "pnpx"]);
/** 带子命令的写法：`bun x`、`npm exec`、`pnpm dlx`、`yarn dlx`。 */
const RUNNER_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
	bun: new Set(["x"]),
	npm: new Set(["exec", "x"]),
	pnpm: new Set(["dlx"]),
	yarn: new Set(["dlx"]),
};
/** 这两个从不看本地安装，每次都取 registry 的包。 */
const ALWAYS_DOWNLOADS = new Set(["pnpx", "pnpm", "yarn"]);
/** 会原样执行后面命令的命令；只有它们后面的 `npx` 才是在运行，`grep npx` 不是。 */
const WRAPPERS = new Set([
	"command",
	"env",
	"exec",
	"find",
	"nice",
	"nohup",
	"setsid",
	"stdbuf",
	"sudo",
	"time",
	"timeout",
	"xargs",
]);
/** `bash -c "..."` 里的命令是一整个字符串，要拆开再看。 */
const SHELLS = new Set(["bash", "dash", "ksh", "sh", "zsh"]);
/** 不改变取包来源和目录的开关。其余的开关可能换目录或带参数，按未安装处理。 */
const NEUTRAL_FLAGS = new Set([
	"--bun",
	"--quiet",
	"--silent",
	"--verbose",
	"--yes",
	"-q",
	"-s",
	"-y",
]);
const CHANGE_DIRECTORY = new Set(["cd", "chdir", "pushd", "popd", "set-location", "sl"]);
const PACKAGE_NAME = /^(?:@[\w.-]+\/)?[\w.-]+$/;
const BIN_SUFFIXES = ["", ".exe", ".cmd", ".bunx"];

interface PackageRun {
	/** 命令里写的包，如 `biome`、`@biomejs/biome@2.0.0`。 */
	specs: string[];
	/** 本地有没有都要当成会下载。 */
	alwaysDownloads: boolean;
}

function unquote(token: string): string {
	return token.replace(/^(["'])(.*)\1$/s, "$2");
}

function commandName(token: string): string {
	return basename(token.replaceAll("\\", "/"))
		.toLowerCase()
		.replace(/\.(?:cmd|exe|ps1)$/, "");
}

/** 从 `at` 开始是不是包执行器；是则返回它的参数从哪里开始。 */
function runnerAt(tokens: readonly string[], at: number): { name: string; args: number } | null {
	const name = commandName(tokens[at]);
	if (RUNNERS.has(name)) return { name, args: at + 1 };
	const next = tokens[at + 1];
	return next && Object.hasOwn(RUNNER_SUBCOMMANDS, name) && RUNNER_SUBCOMMANDS[name].has(next)
		? { name, args: at + 2 }
		: null;
}

/** 这条命令会运行哪些包；不是包执行器，或明确禁止下载时返回 null。 */
export function parsePackageRun(rawTokens: readonly string[]): PackageRun | null {
	const tokens = rawTokens.map(unquote);
	if (tokens.length === 0) return null;
	let runner = runnerAt(tokens, 0);
	if (!runner && WRAPPERS.has(commandName(tokens[0]))) {
		for (let i = 1; i < tokens.length && !runner; i++) runner = runnerAt(tokens, i);
	}
	if (!runner) return null;

	const named: string[] = [];
	let command: string | undefined;
	let alwaysDownloads = ALWAYS_DOWNLOADS.has(runner.name);
	for (let i = runner.args; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--") {
			command = tokens[i + 1];
			break;
		}
		if (!token.startsWith("-")) {
			command = token;
			break;
		}
		if (token === "--no-install" || token === "--no") return null;
		if (token === "-p" || token === "--package") {
			if (tokens[i + 1]) named.push(tokens[++i]);
		} else if (token.startsWith("--package=")) {
			named.push(token.slice("--package=".length));
		} else if (token === "--version" || token === "--help" || token === "-h") {
			return null;
		} else if (!NEUTRAL_FLAGS.has(token)) {
			alwaysDownloads = true;
		}
	}
	const specs = named.length > 0 ? named : command ? [command] : [];
	return specs.length > 0 ? { specs, alwaysDownloads } : null;
}

/** 一条命令实际会执行的命令：`bash -c` 拆成字符串里的各条，其余就是它自己。 */
function nestedCommands(tokens: string[]): string[][] {
	if (!tokens[0] || !SHELLS.has(commandName(tokens[0]))) return [tokens];
	return tokens.slice(1).flatMap((token) =>
		unquote(token)
			.split(/[;&|()\n]+/)
			.map((part) => part.trim().split(/\s+/)),
	);
}

/** 从 cwd 往上，有没有一层 node_modules 装了这个包（或同名的可执行文件）。 */
async function isInstalled(
	name: string,
	cwd: string,
	paths: TargetPathSemantics,
	exists: PathExists,
): Promise<boolean> {
	const relative = [`node_modules/${name}/package.json`];
	if (!name.startsWith("@"))
		relative.push(...BIN_SUFFIXES.map((suffix) => `node_modules/.bin/${name}${suffix}`));
	if (!paths.isAbsolute(cwd)) return false;
	const candidates: string[] = [];
	for (let dir = paths.resolve(cwd, "."); ;) {
		for (const path of relative) candidates.push(paths.resolve(dir, path));
		const parent = paths.resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	const found = await Promise.all(candidates.map((path) => exists(path).catch(() => false)));
	return found.includes(true);
}

/**
 * 命令里会从 registry 下载并执行的包，按 `[命令序号, 包]` 返回。
 *
 * 写了版本号的一律算：bunx 不拿本地版本比对，直接下载。命令里有 `cd` 时，要求原目录和
 * 途经目录都装了；目录看不出来（变量、`cd -`）就算没装。
 */
export async function findPackageDownloads(
	commands: ReadonlyArray<{ tokens: string[] }>,
	cwd: string,
	paths: TargetPathSemantics,
	exists: PathExists,
): Promise<Array<{ index: number; spec: string }>> {
	const downloads: Array<{ index: number; spec: string }> = [];
	const directories = [cwd];
	let directoryKnown = true;
	for (const [index, { tokens }] of commands.entries()) {
		if (CHANGE_DIRECTORY.has(tokens[0]?.toLowerCase())) {
			const target = tokens[1] && unquote(tokens[1]);
			if (tokens.length === 2 && target && !/^[-~]|[$`*?]/.test(target))
				directories.push(paths.resolve(directories[directories.length - 1], target));
			else directoryKnown = false;
			continue;
		}
		for (const nested of nestedCommands(tokens)) {
			const run = parsePackageRun(nested);
			if (!run) continue;
			for (const spec of run.specs) {
				const local =
					!run.alwaysDownloads &&
					directoryKnown &&
					PACKAGE_NAME.test(spec) &&
					(
						await Promise.all(directories.map((dir) => isInstalled(spec, dir, paths, exists)))
					).every(Boolean);
				if (!local) downloads.push({ index, spec });
			}
		}
	}
	return downloads;
}
