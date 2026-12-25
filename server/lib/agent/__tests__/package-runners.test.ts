import { describe, expect, test } from "bun:test";
import {
	classifyDanger,
	resolvePermissionDecision,
	shouldTriggerDangerReflection,
} from "../../../services/narrator-permission";
import { analyzeShellCommand } from "../bash-analyze";
import { posixPathSemantics, windowsPathSemantics } from "../execution/path-semantics";
import { buildDangerReflectionPrompt } from "../loop";

const CWD = "/repo/packages/web";

/** Analyze with only these paths present on the target machine. */
function analyze(command: string, installed: string[] = [], cwd = CWD) {
	const present = new Set(installed);
	return analyzeShellCommand(command, cwd, "bash", posixPathSemantics, async (path) =>
		present.has(path),
	);
}

const downloads = async (command: string, installed?: string[], cwd?: string) =>
	(await analyze(command, installed, cwd)).packageDownloads;

type Analysis = Awaited<ReturnType<typeof analyze>>;
const decide = (
	bashAnalysis: Analysis,
	permMode: "default" | "acceptEdits" | "readOnly" | "bypassPermissions",
	extra = {},
) =>
	resolvePermissionDecision({
		toolName: "Bash",
		input: { command: "test" },
		permMode,
		cwd: CWD,
		bashAnalysis,
		...extra,
	});

const BIOME = "/repo/node_modules/@biomejs/biome/package.json";

describe("packages run by name", () => {
	test("an installed package keeps running without approval", async () => {
		const analysis = await analyze("bunx @biomejs/biome check .", [BIOME]);
		expect(analysis.packageDownloads).toBeUndefined();
		expect(analysis.allWhitelisted).toBe(true);
		expect(analysis.allReadOnly).toBe(true);
		expect(decide(analysis, "default")).toBe("allow");
	});

	test("a missing package needs approval, or is refused where nobody can approve", async () => {
		for (const command of ["bunx tsgo --noEmit", "bunx biome check .", "npx tsc --noEmit"]) {
			const analysis = await analyze(command);
			expect(analysis.packageDownloads, command).toHaveLength(1);
			expect(decide(analysis, "default"), command).toBe("ask");
			expect(decide(analysis, "acceptEdits"), command).toBe("ask");
			expect(decide(analysis, "readOnly"), command).toBe("deny");
		}
	});

	test("the local bin of another package counts as installed", async () => {
		expect(await downloads("bunx tsc", ["/repo/node_modules/.bin/tsc"])).toBeUndefined();
		expect(await downloads("bunx tsc", ["/other/node_modules/.bin/tsc"])).toEqual(["tsc"]);
	});

	test("finds every way of running a package", async () => {
		for (const [command, spec] of [
			["bun x foo", "foo"],
			["bunx --bun foo", "foo"],
			['bunx "foo" --flag', "foo"],
			["npx -y foo", "foo"],
			["npx --package=foo bar", "foo"],
			["npx -p foo bar", "foo"],
			["npm exec -- foo", "foo"],
			["pnpm dlx foo", "foo"],
			["yarn dlx foo", "foo"],
			["FOO=1 bunx foo", "foo"],
			["timeout 60 bunx foo", "foo"],
			["ls | xargs npx foo", "foo"],
			["find . -name '*.ts' -exec bunx foo {} +", "foo"],
			["bun test && bunx foo", "foo"],
			['bash -c "ls; bunx foo"', "foo"],
			["echo $(bunx foo)", "foo"],
		])
			expect(await downloads(command), command).toEqual([spec]);
	});

	test("ignores commands that run no package", async () => {
		for (const command of [
			"grep -rn npx docs",
			"bun test",
			"npm ls foo",
			"npx --no-install foo",
			"bunx --version",
			"echo bunx foo",
		])
			expect(await downloads(command), command).toBeUndefined();
	});

	test("a version always downloads: the local one is not compared", async () => {
		expect(await downloads("bunx @biomejs/biome@2.0.0 check .", [BIOME])).toEqual([
			"@biomejs/biome@2.0.0",
		]);
	});

	test("options that may change the directory or registry are not trusted", async () => {
		expect(await downloads("npx --prefix=/tmp @biomejs/biome", [BIOME])).toHaveLength(1);
	});

	test("cd moves the lookup, and an unreadable target counts as not installed", async () => {
		expect(await downloads("cd /tmp && bunx @biomejs/biome", [BIOME])).toHaveLength(1);
		expect(await downloads("cd ../api && bunx @biomejs/biome", [BIOME])).toBeUndefined();
		expect(await downloads("cd $DIR && bunx @biomejs/biome", [BIOME])).toHaveLength(1);
	});

	test("looks on the target machine with its own path grammar", async () => {
		const seen: string[] = [];
		const analysis = await analyzeShellCommand(
			"bunx tsc --noEmit",
			"C:\\repo",
			"powershell",
			windowsPathSemantics,
			async (path) => {
				seen.push(path);
				return path === "C:\\repo\\node_modules\\.bin\\tsc.exe";
			},
		);
		expect(analysis.packageDownloads).toBeUndefined();
		expect(seen.every((path) => path.startsWith("C:\\"))).toBe(true);
	});

	test("an unreachable machine counts as not installed", async () => {
		const analysis = await analyzeShellCommand("bunx tsc", CWD, "bash", posixPathSemantics, () =>
			Promise.reject(new Error("offline")),
		);
		expect(analysis.packageDownloads).toEqual(["tsc"]);
	});
});

describe("danger reflection for downloaded packages", () => {
	const classify = (command: string, bashAnalysis: Analysis) =>
		classifyDanger("Bash", { command }, CWD, bashAnalysis);

	test("pauses at every enabled level and names the package", async () => {
		const command = "bunx biome format .";
		const danger = classify(command, await analyze(command));
		if (!danger) throw new Error("expected a danger");
		expect(danger).toMatchObject({ severity: "high", packages: ["biome"] });
		for (const level of ["light", "standard", "strict"] as const)
			expect(shouldTriggerDangerReflection(danger, level), level).toBe(true);
	});

	test("an installed package does not pause", async () => {
		const command = "bunx @biomejs/biome check .";
		expect(classify(command, await analyze(command, [BIOME]))).toBeNull();
	});

	test("the user's own command rule still wins", async () => {
		const rule = [{ pattern: "bunx tsc", enabled: true }];
		const analysis = await analyze("bunx tsc");
		expect(decide(analysis, "default", { commandWhitelist: rule })).toBe("allow");
		expect(classifyDanger("Bash", { command: "bunx tsc" }, CWD, analysis, [], rule)).toBeNull();
	});

	test("keeps the package check next to another risk in the same command", async () => {
		const command = "rm -rf / ; bunx foo";
		const danger = classify(command, await analyze(command));
		expect(danger?.packages).toEqual(["foo"]);
		expect([danger?.summary, ...(danger?.consequences ?? [])].join("\n")).toMatch(/delete/i);
	});

	test("the review must see identity, contents and version, in both languages", async () => {
		const danger = classify("bunx foo", await analyze("bunx foo"));
		if (!danger) throw new Error("expected a danger");
		const prompt = (packages: string[] | undefined, locale: "en" | "zh-CN") =>
			buildDangerReflectionPrompt(
				{
					behavior: "dangerReflection",
					requestId: "req-1",
					danger: { ...danger, packages },
					fingerprint: "fp-1",
					reflectionLevel: "standard",
					input: { command: "bunx foo" },
					decision: new Promise(() => {}),
				},
				"Bash",
				{ command: "bunx foo" },
				locale,
			);
		expect(prompt(["foo"], "en")).toContain("downloads foo by name");
		expect(prompt(["foo"], "en")).toContain("npm pack");
		expect(prompt(["foo"], "zh-CN")).toContain("包核验：这个命令会按名字下载 foo");
		expect(prompt(undefined, "en")).not.toContain("Package check");
	});
});
